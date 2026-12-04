/** The ImageWriter Swift module (native/ios/ImageWriter): an image file rewritten as a JPEG at a given size and blur. */

const { withNativeModuleFiles } = require("./nativeModuleFiles");

const MODULE_FILES = ["ImageWriter.swift", "ImageWriter.m", "JPEGWriter.swift"];

function withImageWriter(config) {
  return withNativeModuleFiles(config, "ImageWriter", MODULE_FILES);
}

module.exports = withImageWriter;
module.exports.MODULE_FILES = MODULE_FILES;
