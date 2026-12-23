import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root: string = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export async function runTests(kind: string): Promise<number> {
    if (!["all", "unit", "integration"].includes(kind)) throw new Error("Invalid suite: all, unit, or integration");
    const paths: string[] = [];
    for (const type of kind === "all" ? ["unit", "integration"] : [kind]) {
        const selected: string[] = [];
        async function discover(path: string): Promise<void> {
            const entries: Dirent[] = await readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException): Dirent[] => {
                if (error.code === "ENOENT") return [];
                throw error;
            });
            for (const entry of entries) {
                const child: string = join(path, entry.name);
                if (entry.isDirectory()) await discover(child);
                else if (entry.isFile() && entry.name.endsWith(".test.ts")) selected.push(child);
            }
        }
        await discover(join(root, "test", type));
        if (!selected.length) throw new Error(`No test files in ${type} suite`);
        paths.push(...selected);
    }
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    const child: ChildProcess = spawn(process.execPath, ["--test", ...paths.sort()], { stdio: "inherit", env });
    const code: number = await new Promise<number>((resolveExit: (code: number) => void, reject: (error: Error) => void): void => {
        child.once("error", reject);
        child.once("exit", (status: number | null, signal: NodeJS.Signals | null): void => resolveExit(status ?? (signal ? 1 : 0)));
    });
    return code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = await runTests(process.argv[2]);
}
