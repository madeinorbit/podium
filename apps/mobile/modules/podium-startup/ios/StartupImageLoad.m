#import <Foundation/Foundation.h>
#import <os/log.h>

// Earliest marker in this image, before UIKit constructs the app delegate.
// The capture driver separately measures launch invocation; dyld work before
// this constructor must not be attributed to application or replica startup.
@interface PodiumStartupImageLoad : NSObject
@end

@implementation PodiumStartupImageLoad
+ (void)load {
  NSDictionary *value = @{
    @"version": @1,
    @"name": @"native.image-load",
    @"uptimeMs": @([NSProcessInfo processInfo].systemUptime * 1000),
    @"mainThread": @([NSThread isMainThread])
  };
  NSData *data = [NSJSONSerialization dataWithJSONObject:value options:NSJSONWritingSortedKeys error:nil];
  if (data) {
    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    os_log_with_type(os_log_create("dev.podium.mobile", "startup"), OS_LOG_TYPE_DEFAULT,
      "[podium-startup-native] %{public}@", json);
  }
}
@end
