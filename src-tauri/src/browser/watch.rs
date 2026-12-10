use std::ffi::c_void;

use objc2::{
    class, define_class,
    encode::{Encoding, RefEncode},
    msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool, Sel},
    AllocAnyThread, DefinedClass,
};
use objc2_foundation::{NSDictionary, NSObject, NSObjectProtocol, NSString, NSURL};
use objc2_web_kit::WKWebView;
use tauri::{Manager, WebviewWindow};

const KEYS: [&str; 2] = ["URL", "loading"];

pub(super) struct Ivars {
    window: WebviewWindow,
    id: String,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements and `PageObserver`
    // does not implement `Drop`.
    #[unsafe(super(NSObject))]
    #[name = "IrgatBrowserPageObserver"]
    #[ivars = Ivars]
    pub(super) struct PageObserver;

    unsafe impl NSObjectProtocol for PageObserver {}

    impl PageObserver {
        #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
        fn observe(
            &self,
            path: Option<&NSString>,
            object: Option<&AnyObject>,
            _change: *mut AnyObject,
            _context: *mut c_void,
        ) {
            let (Some(path), Some(view)) =
                (path, object.and_then(|object| object.downcast_ref::<WKWebView>()))
            else {
                return;
            };
            let Ivars { window, id } = self.ivars();
            match path.to_string().as_str() {
                "URL" => {
                    let url = unsafe { view.URL() }
                        .and_then(|url| url.absoluteString())
                        .map(|url| url.to_string())
                        .filter(|url| url.starts_with("http:") || url.starts_with("https:"));
                    if let Some(url) = url {
                        super::emit(window, id, "url", url);
                    }
                }
                "loading" if !unsafe { view.isLoading() } => {
                    super::emit(window, id, "stopped", String::new());
                }
                _ => {}
            }
        }
    }
);

/// `SecTrustRef`, typed so message encodings match WebKit's.
#[repr(C)]
pub(super) struct SecTrust {
    _private: [u8; 0],
}

unsafe impl RefEncode for SecTrust {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("__SecTrust", &[]));
}

/// `NSURLSessionAuthChallengeDisposition` values.
const USE_CREDENTIAL: isize = 0;
const DEFAULT_HANDLING: isize = 1;
/// NSURLErrorDomain codes for a certificate the system does not trust:
/// `NSURLErrorSecureConnectionFailed` (also a name mismatch, e.g. a
/// public certificate reached by IP) through `...NotYetValid`.
const CERT_ERRORS: std::ops::RangeInclusive<isize> = -1204..=-1200;

type ChallengeHandler = block2::Block<dyn Fn(isize, *mut AnyObject)>;

pub(super) struct DelegateIvars {
    /// Whether the user trusted this `host:port`'s certificate.
    is_trusted: Box<dyn Fn(&str) -> bool>,
    /// Reports a load refused for its certificate, with its `host:port`.
    on_cert_error: Box<dyn Fn(String)>,
    /// Wry's own delegate; everything this class does not handle goes there.
    original: Retained<AnyObject>,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements and `NavDelegate`
    // does not implement `Drop`.
    #[unsafe(super(NSObject))]
    #[name = "IrgatBrowserNavDelegate"]
    #[ivars = DelegateIvars]
    pub(super) struct NavDelegate;

    unsafe impl NSObjectProtocol for NavDelegate {}

    impl NavDelegate {
        #[unsafe(method(respondsToSelector:))]
        fn responds(&self, sel: Sel) -> Bool {
            let own: Bool = unsafe { msg_send![super(self), respondsToSelector: sel] };
            let theirs: Bool =
                unsafe { msg_send![&*self.ivars().original, respondsToSelector: sel] };
            Bool::new(own.as_bool() || theirs.as_bool())
        }

        #[unsafe(method(forwardingTargetForSelector:))]
        fn forward(&self, sel: Sel) -> *mut AnyObject {
            let original = &self.ivars().original;
            let theirs: Bool = unsafe { msg_send![&**original, respondsToSelector: sel] };
            if theirs.as_bool() {
                Retained::as_ptr(original).cast_mut()
            } else {
                unsafe { msg_send![super(self), forwardingTargetForSelector: sel] }
            }
        }

        #[unsafe(method(webView:didReceiveAuthenticationChallenge:completionHandler:))]
        fn challenge(
            &self,
            view: *mut AnyObject,
            challenge: &AnyObject,
            handler: &ChallengeHandler,
        ) {
            let DelegateIvars { is_trusted, original, .. } = self.ivars();
            let space: Option<Retained<AnyObject>> =
                unsafe { msg_send![challenge, protectionSpace] };
            let Some(space) = space else {
                return handler.call((DEFAULT_HANDLING, std::ptr::null_mut()));
            };
            let method: Option<Retained<NSString>> =
                unsafe { msg_send![&*space, authenticationMethod] };
            if method.is_none_or(|m| m.to_string() != "NSURLAuthenticationMethodServerTrust") {
                let sel = objc2::sel!(webView:didReceiveAuthenticationChallenge:completionHandler:);
                let theirs: Bool = unsafe { msg_send![&**original, respondsToSelector: sel] };
                if theirs.as_bool() {
                    let _: () = unsafe {
                        msg_send![
                            &**original,
                            webView: view,
                            didReceiveAuthenticationChallenge: challenge,
                            completionHandler: handler
                        ]
                    };
                    return;
                }
                return handler.call((DEFAULT_HANDLING, std::ptr::null_mut()));
            }
            let host: Option<Retained<NSString>> = unsafe { msg_send![&*space, host] };
            let port: isize = unsafe { msg_send![&*space, port] };
            let trust: *mut SecTrust = unsafe { msg_send![&*space, serverTrust] };
            let key = host.and_then(|host| super::space_key(&host.to_string(), port));
            // Only a server the user explicitly trusted skips the system's
            // check; every other one gets macOS's normal verdict.
            if !trust.is_null() && key.is_some_and(|key| is_trusted(&key)) {
                let credential: Option<Retained<AnyObject>> = unsafe {
                    msg_send![class!(NSURLCredential), credentialForTrust: trust]
                };
                if let Some(credential) = credential {
                    return handler.call((USE_CREDENTIAL, Retained::as_ptr(&credential).cast_mut()));
                }
            }
            handler.call((DEFAULT_HANDLING, std::ptr::null_mut()));
        }

        /// A top-level load the system refused for its certificate becomes
        /// `cert-error`, so the panel can offer to trust that server.
        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn failed(
            &self,
            view: Option<&AnyObject>,
            navigation: *mut AnyObject,
            error: &AnyObject,
        ) {
            let DelegateIvars { on_cert_error, original, .. } = self.ivars();
            let code: isize = unsafe { msg_send![error, code] };
            let domain: Option<Retained<NSString>> = unsafe { msg_send![error, domain] };
            if CERT_ERRORS.contains(&code)
                && domain.is_some_and(|d| d.to_string() == "NSURLErrorDomain")
            {
                if let Some(key) = failing_url(error, view)
                    .and_then(|url| super::cert_trust_key(&url).ok())
                {
                    on_cert_error(key);
                }
            }
            let sel = objc2::sel!(webView:didFailProvisionalNavigation:withError:);
            let theirs: Bool = unsafe { msg_send![&**original, respondsToSelector: sel] };
            if theirs.as_bool() {
                let _: () = unsafe {
                    msg_send![
                        &**original,
                        webView: view,
                        didFailProvisionalNavigation: navigation,
                        withError: error
                    ]
                };
            }
        }
    }
);

/// The address a failed load was for: the error's failing URL (string or
/// NSURL form), else the view's own address.
fn failing_url(error: &AnyObject, view: Option<&AnyObject>) -> Option<String> {
    let info: Option<Retained<NSDictionary>> = unsafe { msg_send![error, userInfo] };
    let lookup = |key: &str| {
        let key = NSString::from_str(key);
        info.as_ref().and_then(|info| info.objectForKey(&key))
    };
    let from_string = lookup("NSErrorFailingURLStringKey")
        .and_then(|value| value.downcast::<NSString>().ok())
        .map(|value| value.to_string());
    let as_url = |value: Retained<AnyObject>| {
        value
            .downcast::<NSURL>()
            .ok()
            .and_then(|url| url.absoluteString())
            .map(|url| url.to_string())
    };
    from_string
        .or_else(|| lookup("NSErrorFailingURLKey").and_then(as_url))
        .or_else(|| {
            let url: Option<Retained<AnyObject>> = unsafe { msg_send![view?, URL] };
            url.and_then(as_url)
        })
}

impl NavDelegate {
    fn new(
        original: Retained<AnyObject>,
        is_trusted: impl Fn(&str) -> bool + 'static,
        on_cert_error: impl Fn(String) + 'static,
    ) -> Retained<Self> {
        let delegate = Self::alloc().set_ivars(DelegateIvars {
            is_trusted: Box::new(is_trusted),
            on_cert_error: Box::new(on_cert_error),
            original,
        });
        unsafe { msg_send![super(delegate), init] }
    }
}

/// Observes one view until dropped.
pub(super) struct Watch {
    observer: Retained<PageObserver>,
    view: Retained<WKWebView>,
    delegate: Retained<NavDelegate>,
}

impl Watch {
    pub(super) fn new(window: WebviewWindow, id: String, view: Retained<WKWebView>) -> Self {
        let original: Option<Retained<AnyObject>> =
            unsafe { msg_send![&*view, navigationDelegate] };
        let original = original.unwrap_or_else(|| unsafe { msg_send![class!(NSObject), new] });
        let (app, emitter, emit_id) = (window.app_handle().clone(), window.clone(), id.clone());
        let delegate = NavDelegate::new(
            original,
            move |key| super::cert_trusted(&app, key),
            move |key| super::emit(&emitter, &emit_id, "cert-error", key),
        );
        // WebKit holds its delegate weakly; `Watch` keeps this one alive.
        let _: () = unsafe { msg_send![&*view, setNavigationDelegate: &*delegate] };
        let observer = PageObserver::alloc().set_ivars(Ivars { window, id });
        let observer: Retained<PageObserver> = unsafe { msg_send![super(observer), init] };
        for key in KEYS {
            let key = NSString::from_str(key);
            unsafe {
                let _: () = msg_send![
                    &*view,
                    addObserver: &*observer,
                    forKeyPath: &*key,
                    options: 0usize,
                    context: std::ptr::null_mut::<c_void>()
                ];
            }
        }
        Self {
            observer,
            view,
            delegate,
        }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        let original = &self.delegate.ivars().original;
        let _: () = unsafe { msg_send![&*self.view, setNavigationDelegate: &**original] };
        for key in KEYS {
            let key = NSString::from_str(key);
            unsafe {
                let _: () = msg_send![
                    &*self.view,
                    removeObserver: &*self.observer,
                    forKeyPath: &*key
                ];
            }
        }
    }
}

/// Drives the delegate with real Objective-C objects standing in for
/// wry's delegate and WebKit's challenge and error objects.
#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::RefCell,
        rc::Rc,
        sync::atomic::{AtomicUsize, Ordering},
    };

    static FINISHED: AtomicUsize = AtomicUsize::new(0);

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "IrgatTestWryDelegate"]
        struct FakeWry;

        impl FakeWry {
            #[unsafe(method(webView:didFinishNavigation:))]
            fn finished(&self, _view: *mut AnyObject, _navigation: *mut AnyObject) {
                FINISHED.fetch_add(1, Ordering::SeqCst);
            }
        }
    );

    struct SpaceIvars {
        method: &'static str,
        host: &'static str,
        port: isize,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "IrgatTestProtectionSpace"]
        #[ivars = SpaceIvars]
        struct FakeSpace;

        impl FakeSpace {
            #[unsafe(method_id(authenticationMethod))]
            fn method(&self) -> Retained<NSString> {
                NSString::from_str(self.ivars().method)
            }
            #[unsafe(method_id(host))]
            fn host(&self) -> Retained<NSString> {
                NSString::from_str(self.ivars().host)
            }
            #[unsafe(method(port))]
            fn port(&self) -> isize {
                self.ivars().port
            }
            #[unsafe(method(serverTrust))]
            fn trust(&self) -> *mut SecTrust {
                std::ptr::null_mut()
            }
        }
    );

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "IrgatTestChallenge"]
        #[ivars = Retained<FakeSpace>]
        struct FakeChallenge;

        impl FakeChallenge {
            #[unsafe(method_id(protectionSpace))]
            fn space(&self) -> Retained<FakeSpace> {
                self.ivars().clone()
            }
        }
    );

    fn wry() -> Retained<AnyObject> {
        let wry: Retained<FakeWry> =
            unsafe { msg_send![<FakeWry as objc2::ClassType>::class(), new] };
        Retained::into_super(Retained::into_super(wry))
    }

    fn delegate(
        trusted: &'static [&'static str],
    ) -> (Retained<NavDelegate>, Rc<RefCell<Vec<String>>>) {
        let errors = Rc::new(RefCell::new(Vec::new()));
        let seen = errors.clone();
        let delegate = NavDelegate::new(
            wry(),
            move |key| trusted.contains(&key),
            move |key| seen.borrow_mut().push(key),
        );
        (delegate, errors)
    }

    fn responds(object: &AnyObject, sel: Sel) -> bool {
        let value: Bool = unsafe { msg_send![object, respondsToSelector: sel] };
        value.as_bool()
    }

    #[test]
    fn forwards_what_it_does_not_handle_to_wrys_delegate() {
        let (delegate, _) = delegate(&[]);
        let object: &AnyObject = &delegate;
        assert!(responds(object, objc2::sel!(webView:didFinishNavigation:)));
        assert!(responds(
            object,
            objc2::sel!(webView:didReceiveAuthenticationChallenge:completionHandler:)
        ));
        // Nothing claims a method neither object has, so WebKit keeps
        // its own behaviour for it.
        assert!(!responds(object, objc2::sel!(webView:didCommitNavigation:)));
        let before = FINISHED.load(Ordering::SeqCst);
        let null = std::ptr::null_mut::<AnyObject>();
        let _: () = unsafe { msg_send![object, webView: null, didFinishNavigation: null] };
        assert_eq!(FINISHED.load(Ordering::SeqCst), before + 1);
    }

    fn decide(
        trusted: &'static [&'static str],
        method: &'static str,
        host: &'static str,
        port: isize,
    ) -> isize {
        let (delegate, errors) = delegate(trusted);
        let space = FakeSpace::alloc().set_ivars(SpaceIvars { method, host, port });
        let space: Retained<FakeSpace> = unsafe { msg_send![super(space), init] };
        let challenge = FakeChallenge::alloc().set_ivars(space);
        let challenge: Retained<FakeChallenge> = unsafe { msg_send![super(challenge), init] };
        let decided = Rc::new(RefCell::new(None));
        let record = decided.clone();
        let handler = block2::RcBlock::new(move |disposition: isize, _: *mut AnyObject| {
            *record.borrow_mut() = Some(disposition);
        });
        let null = std::ptr::null_mut::<AnyObject>();
        let _: () = unsafe {
            msg_send![
                &*delegate,
                webView: null,
                didReceiveAuthenticationChallenge: &*challenge,
                completionHandler: &*handler
            ]
        };
        assert!(errors.borrow().is_empty(), "challenges never report errors");
        let disposition = decided.borrow().expect("the handler is always called");
        disposition
    }

    #[test]
    fn leaves_certificates_to_macos_unless_the_server_is_trusted_with_a_trust_object() {
        const SERVER_TRUST: &str = "NSURLAuthenticationMethodServerTrust";
        assert_eq!(
            decide(&[], SERVER_TRUST, "185.98.60.9", 8007),
            DEFAULT_HANDLING
        );
        // Trusted, but without a certificate to vouch for nothing is accepted.
        assert_eq!(
            decide(&["185.98.60.9:8007"], SERVER_TRUST, "185.98.60.9", 8007),
            DEFAULT_HANDLING
        );
        // Other challenges, such as HTTP passwords, keep the default.
        assert_eq!(
            decide(
                &["185.98.60.9:8007"],
                "NSURLAuthenticationMethodHTTPBasic",
                "185.98.60.9",
                8007
            ),
            DEFAULT_HANDLING
        );
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "IrgatTestWebView"]
        struct FakeView;

        impl FakeView {
            #[unsafe(method_id(URL))]
            fn url(&self) -> Retained<NSURL> {
                NSURL::URLWithString(&NSString::from_str("https://pve.lan:8006/")).unwrap()
            }
        }
    );

    fn info(key: &str, value: &AnyObject) -> Retained<AnyObject> {
        let key = NSString::from_str(key);
        unsafe { msg_send![class!(NSDictionary), dictionaryWithObject: value, forKey: &*key] }
    }

    fn fail(
        code: isize,
        info: Option<Retained<AnyObject>>,
        view: Option<&AnyObject>,
    ) -> Vec<String> {
        let (delegate, errors) = delegate(&[]);
        let domain = NSString::from_str("NSURLErrorDomain");
        let info = info
            .as_deref()
            .map_or(std::ptr::null(), |info| info as *const AnyObject);
        let error: Retained<AnyObject> = unsafe {
            msg_send![class!(NSError), errorWithDomain: &*domain, code: code, userInfo: info]
        };
        let null = std::ptr::null_mut::<AnyObject>();
        let view = view.map_or(null, |view| view as *const AnyObject as *mut AnyObject);
        let _: () = unsafe {
            msg_send![
                &*delegate,
                webView: view,
                didFailProvisionalNavigation: null,
                withError: &*error
            ]
        };
        let errors = errors.borrow().clone();
        errors
    }

    fn fail_with(code: isize, url: &str) -> Vec<String> {
        fail(
            code,
            Some(info("NSErrorFailingURLStringKey", &NSString::from_str(url))),
            None,
        )
    }

    #[test]
    fn reports_certificate_failures_with_their_host_and_port_only() {
        let pbs = "https://185.98.60.9:8007/#/dashboard";
        for code in [-1200, -1201, -1202, -1203, -1204] {
            assert_eq!(fail_with(code, pbs), ["185.98.60.9:8007"], "code {code}");
        }
        // A timeout or offline host is not a certificate problem.
        assert!(fail_with(-1001, pbs).is_empty());
        assert!(fail_with(-1009, pbs).is_empty());
        assert!(fail_with(-1205, pbs).is_empty());
    }

    #[test]
    fn finds_the_failing_server_without_the_string_key() {
        let url = NSURL::URLWithString(&NSString::from_str("https://idrac.lan:443/x")).unwrap();
        assert_eq!(
            fail(-1202, Some(info("NSErrorFailingURLKey", &url)), None),
            ["idrac.lan:443"]
        );
        let view: Retained<FakeView> =
            unsafe { msg_send![<FakeView as objc2::ClassType>::class(), new] };
        assert_eq!(fail(-1202, None, Some(&view)), ["pve.lan:8006"]);
        assert!(fail(-1202, None, None).is_empty());
    }
}
