/**
 * Set when the page runs inside one of the Android apps (mobile/): Capacitor injects window.Capacitor, with
 * the app's native plugins under Plugins. Undefined in a normal browser or installed PWA.
 */
interface CapacitorGlobal {
  isNativePlatform(): boolean;
  isPluginAvailable(name: string): boolean;
  Plugins: Record<string, Record<string, (options?: object) => Promise<unknown>>>;
}

const cap = (window as { Capacitor?: CapacitorGlobal }).Capacitor;

export const isNativeApp = !!cap?.isNativePlatform();

/** A native plugin of the Android app, or undefined in a browser (or an older APK that lacks it). */
export function nativePlugin(name: string) {
  return isNativeApp && cap!.isPluginAvailable(name) ? cap!.Plugins[name] : undefined;
}
