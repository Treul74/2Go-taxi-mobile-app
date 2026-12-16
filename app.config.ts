import { ConfigContext, ExpoConfig } from 'expo/config';

const androidMapsKey = process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY_ANDROID;
const iosMapsKey = process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY_IOS;

// Native builds need these at build time (set in .env locally, or the EAS environment).
if (process.env.EAS_BUILD && (!androidMapsKey || !iosMapsKey)) {
  console.warn(
    '[app.config] Missing EXPO_PUBLIC_GOOGLE_MAPS_API_KEY_ANDROID and/or _IOS in this EAS environment. ' +
      'The native build will have no Google Maps key and the map will show the placeholder.',
  );
}

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: '2Go',
  slug: '2gotaxi',
  version: '1.0.0',
  orientation: 'portrait',
  icon: './src/assets/images/icon.png',
  scheme: 'twogo',
  userInterfaceStyle: 'automatic',
  ios: {
    supportsTablet: true,
    bundleIdentifier: 'com.twogo.lusaka',
    infoPlist: {
      // Location and contacts usage strings are set by the expo-location / expo-contacts plugins below.
      UIBackgroundModes: ['location'],
    },
  },
  android: {
    adaptiveIcon: {
      backgroundColor: '#26344F',
      foregroundImage: './src/assets/images/android-icon-foreground.png',
      backgroundImage: './src/assets/images/android-icon-background.png',
      monochromeImage: './src/assets/images/android-icon-monochrome.png',
    },
    predictiveBackGestureEnabled: false,
    package: 'com.twogo.lusaka',
    // Location permissions (incl. background) are added by the expo-location plugin.
    blockedPermissions: [
      'android.permission.RECORD_AUDIO',
      'android.permission.WRITE_CONTACTS', // app only reads contacts
    ],
  },
  web: {
    output: 'static',
    favicon: './src/assets/images/favicon.png',
  },
  plugins: [
    'expo-router',
    'expo-font',
    'expo-web-browser',
    'expo-image',
    'expo-status-bar',
    // Android release signing (production keystore, never debug) + Gradle memory. See the plugin.
    './plugins/withAndroidBuildConfig',
    [
      'expo-splash-screen',
      {
        image: './src/assets/images/asset_splash_screen.png',
        resizeMode: 'cover',
        backgroundColor: '#26344F',
      },
    ],

    [
      // Writes the Android manifest meta-data, the iOS GMSApiKey/AppDelegate init and the Google pod.
      'react-native-maps',
      {
        androidGoogleMapsApiKey: androidMapsKey,
        iosGoogleMapsApiKey: iosMapsKey,
      },
    ],

    [
      'expo-location',
      {
        locationAlwaysAndWhenInUsePermission: '2Go needs your location, even when the app is in the background, to keep navigation and trip tracking working.',
        locationAlwaysPermission: '2Go needs your location, even when the app is in the background, to keep navigation and trip tracking working.',
        locationWhenInUsePermission: '2Go needs your location to show nearby drivers and calculate routes.',
        isAndroidBackgroundLocationEnabled: true,
        isIosBackgroundLocationEnabled: true,
      },
    ],

    [
      'expo-contacts',
      {
        contactsPermission: '2Go accesses your contacts so you can book a ride for someone you know.',
      },
    ],

    [
      'expo-image-picker',
      {
        photosPermission: '2Go accesses your photos so you can upload a driver profile photo.',
        microphonePermission: false,
      },
    ],
  ],
  experiments: {
    typedRoutes: true,
    reactCompiler: true,
  },
  extra: {
    router: {},
    eas: {
      projectId: '02f955a5-17a3-4740-b573-a14faea1df4d',
    },
  },
  owner: 'treul',
});

