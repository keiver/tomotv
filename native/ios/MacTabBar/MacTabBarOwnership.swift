final class MacTabBarOwnership<Scene: AnyObject, Toolbar: AnyObject> {
    private(set) weak var scene: Scene?
    private weak var toolbar: Toolbar?

    func record(scene: Scene, toolbar: Toolbar) {
        self.scene = scene
        self.toolbar = toolbar
    }

    func release(currentToolbar: (Scene) -> Toolbar?, clearToolbar: (Scene) -> Void) {
        let scene = scene
        let toolbar = toolbar
        self.scene = nil
        self.toolbar = nil
        guard let scene, let toolbar, currentToolbar(scene) === toolbar else { return }
        clearToolbar(scene)
    }
}
