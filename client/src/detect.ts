export interface ProcessInfo {
    cmd?: string;
    name?: string;
}

/**
 * Finds the first running process whose command line points inside a Steam
 * `steamapps/common/<Game>` directory. Backslashes are normalized so the same
 * logic works on Windows, macOS, and Linux.
 */
export function detectGameFromProcesses(processes: ProcessInfo[]): string | null {
    for (const processInfo of processes) {
        if (!processInfo.cmd) {
            continue;
        }

        const normalized = processInfo.cmd.replace(/\\/g, "/");
        const match = normalized.match(/steamapps\/common\/([^/"]+)/i);
        if (match) {
            return match[1];
        }
    }

    return null;
}
