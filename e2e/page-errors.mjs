// WebKit reports a same-origin fetch that was cancelled (by navigation or an
// AbortController) as "Fetch API cannot load <url> due to access control checks."
// even when the app catches the rejection, so it is not an application error.
const WEBKIT_CANCELLED_FETCH =
  /^Fetch API cannot load https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/\S* due to access control checks\.$/;

export function isBrowserNoise(browserName, error) {
  if (browserName !== "webkit") return false;
  // WebKit may put the text in `stack` rather than `message`.
  return [error?.message, error?.stack].some((text) => typeof text === "string" && WEBKIT_CANCELLED_FETCH.test(text.trim()));
}
