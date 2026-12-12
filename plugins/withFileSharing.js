const { withInfoPlist } = require("@expo/config-plugins");

/** iPhone and iPad: the app's Documents folder, downloads included, shows in Finder and the Files app. */
function withFileSharing(config) {
  if (process.env.EXPO_TV === "1" || process.env.EXPO_MACCATALYST === "1") return config;
  return withInfoPlist(config, (config) => {
    config.modResults.UIFileSharingEnabled = true;
    config.modResults.LSSupportsOpeningDocumentsInPlace = true;
    return config;
  });
}

module.exports = withFileSharing;
