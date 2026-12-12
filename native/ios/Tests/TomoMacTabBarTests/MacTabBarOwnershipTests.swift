import XCTest
@testable import TomoMacTabBar

final class MacTabBarOwnershipTests: XCTestCase {
    private final class Toolbar {}
    private final class Scene {
        var toolbar: Toolbar?
    }

    private func release(_ ownership: MacTabBarOwnership<Scene, Toolbar>) {
        ownership.release(currentToolbar: { $0.toolbar }, clearToolbar: { $0.toolbar = nil })
    }

    func testTeardownClearsTheRecordedToolbar() {
        let scene = Scene()
        let toolbar = Toolbar()
        let ownership = MacTabBarOwnership<Scene, Toolbar>()
        scene.toolbar = toolbar
        ownership.record(scene: scene, toolbar: toolbar)

        release(ownership)

        XCTAssertNil(scene.toolbar)
    }

    func testOldHostTeardownPreservesAReplacementToolbar() {
        let scene = Scene()
        let oldToolbar = Toolbar()
        let replacement = Toolbar()
        let oldHost = MacTabBarOwnership<Scene, Toolbar>()
        let newHost = MacTabBarOwnership<Scene, Toolbar>()
        scene.toolbar = oldToolbar
        oldHost.record(scene: scene, toolbar: oldToolbar)
        scene.toolbar = replacement
        newHost.record(scene: scene, toolbar: replacement)

        release(oldHost)
        XCTAssertTrue(scene.toolbar === replacement)
        release(newHost)
        XCTAssertNil(scene.toolbar)
    }

    func testTeardownWithoutOwnershipDoesNotClearAToolbar() {
        let scene = Scene()
        let toolbar = Toolbar()
        scene.toolbar = toolbar
        let ownership = MacTabBarOwnership<Scene, Toolbar>()

        ownership.release(currentToolbar: { _ in toolbar }, clearToolbar: { _ in XCTFail("No toolbar is owned") })

        XCTAssertTrue(scene.toolbar === toolbar)
    }

    func testRepeatedTeardownCannotClearAToolbarReinstalledLater() {
        let scene = Scene()
        let toolbar = Toolbar()
        let ownership = MacTabBarOwnership<Scene, Toolbar>()
        scene.toolbar = toolbar
        ownership.record(scene: scene, toolbar: toolbar)
        release(ownership)
        scene.toolbar = toolbar

        release(ownership)

        XCTAssertTrue(scene.toolbar === toolbar)
    }

    func testTeardownOnlyTouchesTheRecordedScene() {
        let first = Scene()
        let second = Scene()
        let firstToolbar = Toolbar()
        let secondToolbar = Toolbar()
        let ownership = MacTabBarOwnership<Scene, Toolbar>()
        first.toolbar = firstToolbar
        second.toolbar = secondToolbar
        ownership.record(scene: first, toolbar: firstToolbar)

        release(ownership)

        XCTAssertNil(first.toolbar)
        XCTAssertTrue(second.toolbar === secondToolbar)
    }

    func testOwnershipDoesNotKeepTheSceneOrToolbarAlive() {
        let ownership = MacTabBarOwnership<Scene, Toolbar>()
        weak var releasedScene: Scene?
        weak var releasedToolbar: Toolbar?
        do {
            let scene = Scene()
            let toolbar = Toolbar()
            scene.toolbar = toolbar
            releasedScene = scene
            releasedToolbar = toolbar
            ownership.record(scene: scene, toolbar: toolbar)
        }

        XCTAssertNil(releasedScene)
        XCTAssertNil(releasedToolbar)
        release(ownership)
    }
}
