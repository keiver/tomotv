//
//  ImageWriter.m
//  TomoTV
//
//  React Native export of the ImageWriter Swift module.
//

#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(ImageWriter, NSObject)

RCT_EXTERN_METHOD(write
                  : (NSString *)source destination
                  : (NSString *)destination maxPixel
                  : (nonnull NSNumber *)maxPixel blur
                  : (nonnull NSNumber *)blur resolver
                  : (RCTPromiseResolveBlock)resolve rejecter
                  : (RCTPromiseRejectBlock)reject)

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

@end
