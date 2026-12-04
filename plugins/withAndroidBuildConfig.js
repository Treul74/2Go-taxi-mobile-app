/**
 * Local Expo config plugin: Android build settings that `expo prebuild`
 * would otherwise regenerate with unsafe/under-sized defaults.
 *
 * 1. Release signing. The prebuild template signs the `release` build type
 *    with the public debug keystore ("Caution! In production, you need to
 *    generate your own keystore"). This plugin makes `release` use a
 *    production upload keystore read from Gradle properties (never committed)
 *    and makes a local release build FAIL if they're missing, instead of
 *    silently producing a debug-signed release APK/AAB.
 *
 *      TWOGO_UPLOAD_STORE_FILE      path to the .jks/.keystore
 *      TWOGO_UPLOAD_STORE_PASSWORD
 *      TWOGO_UPLOAD_KEY_ALIAS
 *      TWOGO_UPLOAD_KEY_PASSWORD
 *
 *    Put them in ~/.gradle/gradle.properties (or pass with -P). On EAS Build
 *    the plugin does nothing: EAS injects its own managed credentials.
 *
 * 2. Gradle JVM memory. The template's 2 GB heap is too small for a
 *    4-architecture React Native build (Hermes + CMake native modules).
 *    Also turns on the Gradle build cache.
 */
const { withAppBuildGradle, withGradleProperties } = require('expo/config-plugins');

const RELEASE_SIGNING_BLOCK = `    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
        release {
            // Production upload keystore, supplied via Gradle properties (see
            // plugins/withAndroidBuildConfig.js). Left unset when the
            // properties are missing so assembleRelease/bundleRelease fail
            // loudly rather than falling back to the debug keystore.
            if (findProperty('TWOGO_UPLOAD_STORE_FILE')) {
                storeFile file(findProperty('TWOGO_UPLOAD_STORE_FILE'))
                storePassword findProperty('TWOGO_UPLOAD_STORE_PASSWORD')
                keyAlias findProperty('TWOGO_UPLOAD_KEY_ALIAS')
                keyPassword findProperty('TWOGO_UPLOAD_KEY_PASSWORD')
            }
        }
    }`;

function patchReleaseSigning(contents) {
  if (contents.includes('TWOGO_UPLOAD_STORE_FILE')) return contents; // already patched

  const signingRe = /    signingConfigs \{\n        debug \{[\s\S]*?\n        \}\n    \}/;
  if (!signingRe.test(contents)) {
    throw new Error('[withAndroidBuildConfig] Could not find the signingConfigs block in app/build.gradle; the prebuild template changed.');
  }
  let next = contents.replace(signingRe, () => RELEASE_SIGNING_BLOCK);

  // Match the release buildType's (commented) `signingConfig signingConfigs.debug` line.
  const releaseRe = /(release \{\n)(?:\s*\/\/[^\n]*\n)*\s*signingConfig signingConfigs\.debug/;
  if (!releaseRe.test(next)) {
    throw new Error('[withAndroidBuildConfig] Could not find the release buildType signingConfig; the prebuild template changed.');
  }
  next = next.replace(releaseRe, (_m, head) => `${head}            signingConfig signingConfigs.release`);
  return next;
}

function setProperty(props, key, value) {
  const existing = props.find((p) => p.type === 'property' && p.key === key);
  if (existing) existing.value = value;
  else props.push({ type: 'property', key, value });
}

module.exports = function withAndroidBuildConfig(config) {
  // EAS Build supplies managed signing credentials itself.
  if (!process.env.EAS_BUILD) {
    config = withAppBuildGradle(config, (c) => {
      c.modResults.contents = patchReleaseSigning(c.modResults.contents);
      return c;
    });
  }

  return withGradleProperties(config, (c) => {
    setProperty(c.modResults, 'org.gradle.jvmargs', '-Xmx4096m -XX:MaxMetaspaceSize=1024m');
    setProperty(c.modResults, 'org.gradle.caching', 'true');
    return c;
  });
};
