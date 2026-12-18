//
//  MultiAudioResourceLoader.m
//  TomoTV
//
//  Created on January 23, 2026.
//  React Native export of the MultiAudioResourceLoader Swift module
//

#import <React/RCTBridgeModule.h>

#import <React/RCTEventEmitter.h>

@interface RCT_EXTERN_MODULE(MultiAudioResourceLoader, RCTEventEmitter)

#if TARGET_OS_TV
RCT_EXTERN_METHOD(hasFailedItem:(NSString *)uri resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
#endif

// Register the plugin with react-native-video
RCT_EXTERN_METHOD(registerVideoPlugin:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

// Configure the resource loader with Jellyfin server details and audio track metadata
RCT_EXTERN_METHOD(configureResourceLoader:(NSString *)baseUrl
                  apiKey:(NSString *)apiKey
                  itemId:(NSString *)itemId
                  audioTracks:(NSArray *)audioTracks
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

// The engine frame provider's I-frame line for the configured item
RCT_EXTERN_METHOD(setIFrameStreamInf:(NSString *)line
                  itemId:(NSString *)itemId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

// Generate a custom protocol URL for multi-audio playback
RCT_EXTERN_METHOD(generateCustomUrl:(NSString *)itemId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

@end
