const { withNativeModuleFiles } = require("./nativeModuleFiles");

const MODULE_FILES = ["MacTabBar.swift", "MacTabBar.m", "MacTabBarOwnership.swift"];

function withMacTabBar(config) {
  return withNativeModuleFiles(config, "MacTabBar", MODULE_FILES);
}

module.exports = withMacTabBar;
module.exports.MODULE_FILES = MODULE_FILES;
