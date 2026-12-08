// WebKit reports a same-origin fetch that was cancelled (by navigation or an
// AbortController) as "Fetch API cannot load <url> due to access control checks."
// even when the app catches the rejection, so it is not an application error.
const WEBKIT_CANCELLED_FETCH =
  /^Fetch API cannot load https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/\S* due to access control checks\.$/;

export function isBrowserNoise(browserName, error) {
  if (browserName !== "webkit") return false;
  // Playwright splits WebKit's text at the first ":" (the one in "http:"), so the
  // full text survives only as the first line of `stack`.
  const firstStackLine = typeof error?.stack === "string" ? error.stack.split("\n")[0].trim() : "";
  return WEBKIT_CANCELLED_FETCH.test(firstStackLine);
}
