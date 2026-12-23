import type { Stats } from "node:fs";
import { lstat, mkdir, readFile, readlink, realpath, rm, symlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root: string = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const peers: string[] = ["@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "@earendil-works/pi-coding-agent", "typebox"];
/** Agent directory holding this extension: <agentDir>/extensions/pi-claude-agent-provider. */
const agentDir: string = resolve(root, "..", "..");
const releasesDir: string = join(agentDir, "install", "releases");

interface HostPackage {
    name: string;
    version: string;
    target: string;
    local: string;
    exists: boolean;
    stale: boolean;
}

/**
 * Resolve the installed release's node_modules.
 *
 * `pi update` keeps only the new release and the one it updated from, so a pinned release path goes
 * stale after two updates. `install/current-version` always names the running release.
 */
async function resolveHostNodeModules(): Promise<string> {
    if (process.env.PI_HOST_NODE_MODULES) {
        return resolve(process.env.PI_HOST_NODE_MODULES);
    }

    const versionFile: string = join(agentDir, "install", "current-version");
    const version: string = (await readFile(versionFile, "utf8").catch((): string => "")).trim();
    if (!version) {
        throw new Error(`Could not read the installed Pi release from ${versionFile}; `
            + "set PI_HOST_NODE_MODULES to the release's node_modules directory");
    }

    return join(releasesDir, version, "node_modules");
}

/** Read the link itself so this also works after Pi removes its target release. */
async function isStaleHostLink(local: string): Promise<boolean> {
    const target: string = resolve(dirname(local), await readlink(local));
    return target.startsWith(releasesDir + "/");
}

export async function linkHostPeers(): Promise<void> {
    const host: string = await resolveHostNodeModules();
    const packages: HostPackage[] = [];
    for (const name of peers) {
        const target: string = await realpath(join(host, name));
        const manifest: { name?: unknown; version?: unknown } = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
        if (manifest.name !== name || typeof manifest.version !== "string" || !manifest.version) {
            throw new Error(`Invalid host package: ${name}`);
        }
        const local: string = join(root, "node_modules", name);
        const existing: Stats | undefined = await lstat(local).catch((error: NodeJS.ErrnoException): undefined => {
            if (error.code === "ENOENT") return undefined;
            throw error;
        });
        let stale: boolean = false;
        if (existing) {
            if (!existing.isSymbolicLink()) {
                throw new Error(`Refusing to overwrite local package: ${name}`);
            }
            if (await realpath(local).catch((): undefined => undefined) !== target) {
                if (!(await isStaleHostLink(local))) {
                    throw new Error(`Refusing to overwrite local package: ${name}`);
                }
                stale = true;
            }
        }
        packages.push({ name, version: manifest.version, target, local, exists: Boolean(existing) && !stale, stale });
    }
    for (const pkg of packages) {
        if (!pkg.exists) {
            await mkdir(dirname(pkg.local), { recursive: true });
            if (pkg.stale) await rm(pkg.local, { force: true });
            await symlink(pkg.target, pkg.local, "dir");
        }
        console.log(`${pkg.name} ${pkg.version}`);
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await linkHostPeers();
}
