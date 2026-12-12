import React
import UIKit

@objc(MacTabBarManager)
class MacTabBarManager: RCTViewManager {
    override static func requiresMainQueueSetup() -> Bool { false }

    override func view() -> UIView! {
        #if targetEnvironment(macCatalyst)
        return MacTabBarHostView()
        #else
        return UIView()
        #endif
    }
}

#if targetEnvironment(macCatalyst)
private final class MacTabBarHostView: UIView {
    private let appearance = MacTabBarAppearanceObserver()
    private let ownership = MacTabBarOwnership<UIWindowScene, NSToolbar>()
    private var captureScheduled = false
    private weak var ownedTabsView: UIView?

    override init(frame: CGRect) {
        super.init(frame: frame)
        appearance.host = self
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    deinit {
        let ownership = ownership
        DispatchQueue.main.async {
            ownership.release(currentToolbar: { $0.titlebar?.toolbar }, clearToolbar: { $0.titlebar?.toolbar = nil })
        }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard window != nil, appearance.parent == nil else { return }
        var responder = next
        while let current = responder {
            if let parent = current as? UIViewController {
                parent.addChild(appearance)
                addSubview(appearance.view)
                appearance.didMove(toParent: parent)
                return
            }
            responder = current.next
        }
    }

    override func didMoveToSuperview() {
        super.didMoveToSuperview()
        if superview == nil {
            releaseToolbar()
            appearance.willMove(toParent: nil)
            appearance.view.removeFromSuperview()
            appearance.removeFromParent()
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scheduleCapture()
    }

    override func removeReactSubview(_ subview: UIView!) {
        let removesOwnedTabs = subview === ownedTabsView
        super.removeReactSubview(subview)
        if removesOwnedTabs { releaseToolbar() }
    }

    func scheduleCapture() {
        guard appearance.hasAppeared, window != nil, !captureScheduled else { return }
        captureScheduled = true
        // Record after UIKit finishes the current appearance/mount transaction.
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.captureScheduled = false
            guard self.appearance.hasAppeared, self.window != nil else { return }
            self.captureToolbar()
        }
    }

    private func captureToolbar() {
        guard let scene = window?.windowScene, let toolbar = scene.titlebar?.toolbar else { return }
        for child in reactSubviews() ?? [] {
            guard let controller = tabController(in: child), controller.viewIfLoaded?.window === window else { continue }
            if let previousScene = ownership.scene, previousScene !== scene { releaseToolbar() }
            ownership.record(scene: scene, toolbar: toolbar)
            ownedTabsView = child
            return
        }
    }

    private func releaseToolbar() {
        ownedTabsView = nil
        ownership.release(currentToolbar: { $0.titlebar?.toolbar }, clearToolbar: { $0.titlebar?.toolbar = nil })
    }

    private func tabController(in view: UIView) -> UITabBarController? {
        if let controller = view.next as? UITabBarController { return controller }
        for child in view.subviews {
            if let controller = tabController(in: child) { return controller }
        }
        return nil
    }
}

private final class MacTabBarAppearanceObserver: UIViewController {
    weak var host: MacTabBarHostView?
    private(set) var hasAppeared = false

    override func loadView() {
        view = UIView(frame: .zero)
        view.isUserInteractionEnabled = false
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        hasAppeared = true
        host?.scheduleCapture()
    }

    override func viewWillDisappear(_ animated: Bool) {
        hasAppeared = false
        super.viewWillDisappear(animated)
    }
}
#endif
