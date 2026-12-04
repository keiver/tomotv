/** The ImagePicker Swift module (native/ios/ImagePicker): the system photo picker for one image. */

const { withNativeModuleFiles } = require("./nativeModuleFiles");

const MODULE_FILES = ["ImagePicker.swift", "ImagePicker.m", "ImageDownscale.swift"];

function withImagePicker(config) {
  return withNativeModuleFiles(config, "ImagePicker", MODULE_FILES);
}

module.exports = withImagePicker;
module.exports.MODULE_FILES = MODULE_FILES;
