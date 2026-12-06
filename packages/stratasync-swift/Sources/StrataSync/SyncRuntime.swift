import Foundation

/// Runtime effects used by the sync state machine. Tests inject a seeded ID
/// sequence and a clock whose sleepers advance only when the harness advances it.
@MainActor
public struct SyncRuntime {
    public var now: () -> TimeInterval
    public var transactionId: () -> String
    public var sleep: (TimeInterval) async throws -> Void
    /// Asks the OS to keep the process running while a snapshot bootstrap is
    /// in flight, and returns the handle that releases it. See
    /// ``SyncBackgroundActivity``.
    public var beginBackgroundActivity: (_ reason: String) -> SyncBackgroundActivity

    public init(
        now: @escaping () -> TimeInterval,
        transactionId: @escaping () -> String,
        sleep: @escaping (TimeInterval) async throws -> Void,
        beginBackgroundActivity: @escaping (_ reason: String) -> SyncBackgroundActivity = { _ in .none }
    ) {
        self.now = now
        self.transactionId = transactionId
        self.sleep = sleep
        self.beginBackgroundActivity = beginBackgroundActivity
    }

    public static var live: SyncRuntime {
        SyncRuntime(
            now: { Date().timeIntervalSince1970 * 1000.0 },
            transactionId: { UUID().uuidString },
            sleep: { try await Task.sleep(for: .seconds($0)) },
            beginBackgroundActivity: SyncBackgroundActivity.expiring
        )
    }
}

/// A held request for background execution time.
///
/// A full bootstrap streams the whole snapshot and only commits at the end, so
/// a download the OS suspends is thrown away and the next start fetches it
/// again from the beginning. For a privacy reconcile that is the difference
/// between one blank launch and every launch staying blank: the quarantine
/// latch is durable until a replacement commits, and a user who opens the app
/// briefly never gives a large snapshot a full foreground session to finish.
/// Holding an activity across fetch and apply lets the bootstrap finish after
/// the app is backgrounded, within the time the OS grants.
public struct SyncBackgroundActivity {
    private let release: () -> Void

    public init(end: @escaping () -> Void) {
        release = end
    }

    /// Releases the request. Call it once.
    public func end() {
        release()
    }

    /// No background time requested (tests, platforms without the API).
    public static let none = SyncBackgroundActivity(end: {})

    /// The platform's background-time request. iOS, watchOS, tvOS and
    /// visionOS use `ProcessInfo.performExpiringActivity`, which is
    /// extension-safe: the activity block parks a background thread until
    /// `end()` or expiry, and the OS keeps the process running while it is
    /// parked. On expiry the bootstrap is suspended with the process and the
    /// durable latch keeps rows hidden, failing closed. macOS does not suspend
    /// background apps, so it only opts out of App Nap for the duration.
    public static func expiring(reason: String) -> SyncBackgroundActivity {
        #if os(macOS)
        let token = ProcessInfo.processInfo.beginActivity(
            options: .userInitiatedAllowingIdleSystemSleep,
            reason: reason
        )
        return SyncBackgroundActivity { ProcessInfo.processInfo.endActivity(token) }
        #elseif canImport(Darwin)
        let released = DispatchSemaphore(value: 0)
        ProcessInfo.processInfo.performExpiringActivity(withReason: reason) { expired in
            if expired {
                released.signal()
            } else {
                released.wait()
            }
        }
        return SyncBackgroundActivity { released.signal() }
        #else
        return .none
        #endif
    }
}
