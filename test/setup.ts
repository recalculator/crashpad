import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Tests must never read or write the developer's real ~/.crashpad, which holds the
// companion pairing, per-repository settings, stored scenarios and discovery caches.
// Each test worker gets its own throwaway home; files that need a specific one still set it.
process.env.CRASHPAD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "crashpad-home-"));
