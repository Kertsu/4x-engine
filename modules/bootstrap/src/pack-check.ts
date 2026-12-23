import { runPackCheck } from "./pack-check/run-pack-check.js";

// pnpm runs a package's script in the package's own folder, and keeps where it was started in
// INIT_CWD. Any other script passes that on too, so it only counts when pnpm ran this one.
const { npm_lifecycle_event: script, INIT_CWD: startedIn } = process.env;
const directory = script === "pack:check" && startedIn ? startedIn : process.cwd();

const { exitCode, stdout, stderr } = await runPackCheck(process.argv.slice(2), directory);
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = exitCode;
