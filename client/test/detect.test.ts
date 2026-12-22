import assert from "node:assert/strict";
import test from "node:test";
import { detectGameFromProcesses } from "../src/detect.js";

test("detectGameFromProcesses handles Windows, macOS, and Linux Steam paths", () => {
    assert.equal(
        detectGameFromProcesses([
            { cmd: "explorer.exe" },
            { cmd: '"C:\\Program Files (x86)\\Steam\\steamapps\\common\\Hades\\Hades.exe"' }
        ]),
        "Hades"
    );

    assert.equal(
        detectGameFromProcesses([
            {
                cmd: "/Users/alice/Library/Application Support/Steam/steamapps/common/Celeste.app/Contents/MacOS/Celeste"
            }
        ]),
        "Celeste.app"
    );

    assert.equal(
        detectGameFromProcesses([
            { cmd: "/home/alice/.steam/steam/steamapps/common/Portal 2/portal2_linux" }
        ]),
        "Portal 2"
    );
});

test("detectGameFromProcesses preserves apostrophes, case-insensitive paths, and missing commands", () => {
    assert.equal(
        detectGameFromProcesses([
            { cmd: "C:\\SteamLibrary\\STEAMAPPS\\COMMON\\Baldur's Gate 3\\bg3.exe" }
        ]),
        "Baldur's Gate 3"
    );
    assert.equal(detectGameFromProcesses([{ name: "steam" }]), null);
    assert.equal(detectGameFromProcesses([{ cmd: "/usr/bin/steam" }]), null);
});
