import { lstat, mkdir, readFile, readlink, realpath, rm, symlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const peers = ["@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "@earendil-works/pi-coding-agent", "typebox"];
/** Agent directory holding this extension: <agentDir>/extensions/pi-claude-agent-provider. */
const agentDir = resolve(root, "..", "..");
const releasesDir = join(agentDir, "install", "releases");

/**
 * Resolve the installed release's node_modules.
 *
 * `pi update` keeps only the new release and the one it updated from, so a pinned release path goes
 * stale after two updates. `install/current-version` always names the running release.
 */
async function resolveHostNodeModules() {
    if (process.env.PI_HOST_NODE_MODULES) {
        return resolve(process.env.PI_HOST_NODE_MODULES);
    }

    const versionFile = join(agentDir, "install", "current-version");
    const version = (await readFile(versionFile, "utf8").catch(() => "")).trim();
    if (!version) {
        throw new Error(`Could not read the installed Pi release from ${versionFile}; `
            + "set PI_HOST_NODE_MODULES to the release's node_modules directory");
    }

    return join(releasesDir, version, "node_modules");
}

/** Read the link itself so this also works after Pi removes its target release. */
async function isStaleHostLink(local) {
    const target = resolve(dirname(local), await readlink(local));
    return target.startsWith(releasesDir + "/");
}

export async function linkHostPeers() {
    const host = await resolveHostNodeModules();
    const packages = [];
    for (const name of peers) {
        const target = await realpath(join(host, name));
        const manifest = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
        if (manifest.name !== name || typeof manifest.version !== "string" || !manifest.version) {
            throw new Error(`Invalid host package: ${name}`);
        }
        const local = join(root, "node_modules", name);
        const existing = await lstat(local).catch((error) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
        });
        let stale = false;
        if (existing) {
            if (!existing.isSymbolicLink()) {
                throw new Error(`Refusing to overwrite local package: ${name}`);
            }
            if (await realpath(local).catch(() => undefined) !== target) {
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
