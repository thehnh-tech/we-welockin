// The phone layout, and the WeLockIn app that shows this page.

/** Narrow screens, and phones held sideways. Same query in app/globals.css. */
export const PHONE = "(max-width: 880px), (max-height: 520px)";

export const isPhone = (): boolean =>
  typeof window !== "undefined" && !!window.matchMedia?.(PHONE).matches;

/** Asks the app to show the code of the room: it draws the top bar itself. */
export const INVITE_MESSAGE = "study-room:invite";

type AppWindow = Window & {
  /** Set before the page loads by the app versions that draw the top bar. */
  __welockinHeader?: boolean;
  ReactNativeWebView?: { postMessage(message: string): void };
};

/** False in a browser, and in an app that leaves the top bar to the page. */
export function askAppToInvite(): boolean {
  const app = window as AppWindow;
  if (!app.__welockinHeader || !app.ReactNativeWebView) return false;
  app.ReactNativeWebView.postMessage(INVITE_MESSAGE);
  return true;
}
