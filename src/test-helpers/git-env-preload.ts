// `bun test` preload: fixture repos must never see the index or GIT_DIR of a
// hook that launched the test run (#361).
import { scrubInheritedGitEnv } from "./git-env";

scrubInheritedGitEnv();
