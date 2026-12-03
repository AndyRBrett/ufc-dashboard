// One way to start the test browser, shared by every browser gate.
//
// A preinstalled Chromium (PLAYWRIGHT_BROWSERS_PATH/chromium, as cloud and CI
// images provide) is used when present, so a Playwright upgrade whose pinned
// browser revision isn't downloaded can't fail a gate that has nothing to do
// with it. check-ai-history once launched without this and was the only gate
// that broke on such an image.
//
// Takes the `chromium` the caller resolved: several gates fall back to
// playwright-core, or skip, when playwright isn't installed, and a static
// import here would turn that into a crash.
import { existsSync } from "node:fs";
import { join } from "node:path";

export function chromiumExecutable() {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const exe = root ? join(root, "chromium") : undefined;
  return exe && existsSync(exe) ? exe : undefined;
}

// No test browser ever reaches the real Supabase project. Every gate that
// boots the app without stubbing it used to sign up a real anonymous user in
// production on each run (hundreds of throwaway logins in auth.users). The
// host resolver refuses *.supabase.co, so such a request fails like an
// offline phone, while a test's own page.route() stubs still answer, since
// interception happens before any lookup. A resolver rule rather than a
// context route, because check:sw needs the HTTP cache, which Playwright
// turns off once any route is set. check:auth holds it.
export const NO_PROD_DB_ARG = "--host-resolver-rules=MAP *.supabase.co ~NOTFOUND, MAP supabase.co ~NOTFOUND";

export function launchChromium(chromium, opts = {}) {
  const exe = chromiumExecutable();
  const args = [...(opts.args || []), NO_PROD_DB_ARG];
  return chromium.launch(exe ? { ...opts, args, executablePath: exe } : { ...opts, args });
}
