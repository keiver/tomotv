//
//  ImagePicker.m
//  TomoTV
//
//  React Native export of the ImagePicker Swift module.
//

#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(ImagePicker, NSObject)

RCT_EXTERN_METHOD(pick
                  : (nonnull NSNumber *)maxPixel resolver
                  : (RCTPromiseResolveBlock)resolve rejecter
                  : (RCTPromiseRejectBlock)reject)

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

@end
