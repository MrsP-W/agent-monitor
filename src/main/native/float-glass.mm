// 给浮标垫一块系统自带的玻璃：网页只能模糊自己，透不出后面的桌面。
#import <AppKit/AppKit.h>
#include <node_api.h>

static NSView* makeGlass(NSRect frame, CGFloat radius) {
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 260000
  if (@available(macOS 26.0, *)) {
    NSGlassEffectView* glass = [[NSGlassEffectView alloc] initWithFrame:frame];
    glass.cornerRadius = radius;
    return glass;
  }
#endif
  NSVisualEffectView* blur = [[NSVisualEffectView alloc] initWithFrame:frame];
  blur.material = NSVisualEffectMaterialPopover;
  blur.blendingMode = NSVisualEffectBlendingModeBehindWindow;
  blur.state = NSVisualEffectStateActive;
  // 透到窗口后面的模糊不认图层圆角，要用遮罩图切。
  NSImage* mask = [NSImage imageWithSize:NSMakeSize(radius * 2 + 1, radius * 2 + 1) flipped:NO drawingHandler:^BOOL(NSRect rect) {
    [[NSColor blackColor] set];
    [[NSBezierPath bezierPathWithRoundedRect:rect xRadius:radius yRadius:radius] fill];
    return YES;
  }];
  mask.capInsets = NSEdgeInsetsMake(radius, radius, radius, radius);
  mask.resizingMode = NSImageResizingModeStretch;
  blur.maskImage = mask;
  return blur;
}

/** attach(窗口句柄, x, y, 宽, 高, 圆角)：坐标从窗口左上角算。成功返回 true。 */
static napi_value attach(napi_env env, napi_callback_info info) {
  size_t count = 6, length = 0;
  napi_value args[6], result;
  void* data = nullptr;
  double n[5] = {};
  napi_get_boolean(env, false, &result);
  if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 6 ||
      napi_get_buffer_info(env, args[0], &data, &length) != napi_ok || length != sizeof(void*)) return result;
  for (int i = 0; i < 5; i++) if (napi_get_value_double(env, args[i + 1], &n[i]) != napi_ok) return result;
  @autoreleasepool {
    NSView* view = (__bridge NSView*)*static_cast<void**>(data);
    NSView* content = view.window.contentView;
    if (!content) return result;
    CGFloat y = content.isFlipped ? n[1] : NSHeight(content.bounds) - n[1] - n[3];
    NSView* glass = makeGlass(NSMakeRect(n[0], y, n[2], n[3]), n[4]);
    [content addSubview:glass positioned:NSWindowBelow relativeTo:nil];
  }
  napi_get_boolean(env, true, &result);
  return result;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "attach", NAPI_AUTO_LENGTH, attach, nullptr, &fn);
  napi_set_named_property(env, exports, "attach", fn);
  return exports;
}
