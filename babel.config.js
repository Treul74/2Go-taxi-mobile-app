module.exports = function (api) {
  api.cache(true);
  return {
    presets: [
      ['babel-preset-expo', { jsxImportSource: 'nativewind' }],
      'nativewind/babel',
    ],
    // No `react-native-reanimated/plugin` here: babel-preset-expo (SDK 58) adds
    // `react-native-worklets/plugin` automatically when it is installed, and the
    // Reanimated plugin is only a re-export of it, so listing it applied it twice.
  };
};
