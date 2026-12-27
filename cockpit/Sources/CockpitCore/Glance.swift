import Foundation

// The /api/glance contract, schema 1 (docs/api.md#get-apiglance).
//
// Decoding is deliberately forgiving in one direction only: fields the daemon
// omits (it strips nulls) default to nil, and enum values this build does not
// know decode to `.unknown` instead of failing the whole payload. A newer
// daemon must never blank an older cockpit.

public struct Glance: Codable, Sendable, Equatable {
    public var schema: Int
    public var ts: Double?
    public var generatedAt: Double?
    public var ageMs: Double?
    public var stale: Bool?
    public var fastMs: Double?
    public var verdict: Verdict
    public var counts: Counts
    public var hosts: [Host]
    public var runners: [Runner]
    public var queue: [QueueItem]
    public var incidents: [Incident]
    /// Failed runs in the last two hours, with why. Absent from daemons older
    /// than the field.
    public var failures: [FailureRow]?
    /// Active runs, and runs finished in the last two hours (compact).
    public var runs: [RunRow]?
    public var recent: [RunRow]?
    /// Standing risks currently open on the coordinator.
    public var posture: PostureSummary?
    public var admission: Admission?
    /// Standby tiers (docs/design/tiers.md). Absent while the controller is off.
    public var tiers: Tiers?
    /// The night cap (dashboard/lib/night-cap.js). Absent while it is off.
    public var nightCap: NightCap?
    public var collector: Collector?
    public var api: RateLimit?

    public static let supportedSchema = 1
}

public enum Tone: String, Codable, Sendable, Comparable, CaseIterable {
    case critical, warning, info, ok, unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Tone(rawValue: raw) ?? .unknown
    }

    /// Severity order: critical is "largest".
    var rank: Int {
        switch self {
        case .critical: 4
        case .warning: 3
        case .unknown: 2
        case .info: 1
        case .ok: 0
        }
    }

    public static func < (a: Tone, b: Tone) -> Bool { a.rank < b.rank }
}

public struct NextMove: Codable, Sendable, Equatable {
    public var label: String
    public var kind: String
    public var action: String?
    public var then: String?
    public var url: String?
    public var command: String?
    public var secondary: String?

    public init(label: String, kind: String, action: String? = nil, then: String? = nil,
                url: String? = nil, command: String? = nil, secondary: String? = nil) {
        self.label = label; self.kind = kind; self.action = action; self.then = then
        self.url = url; self.command = command; self.secondary = secondary
    }
}

public struct Finding: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var tone: Tone
    public var title: String
    public var sentence: String?
    public var evidence: [String]?
    public var next: NextMove?
    /// account-blocked only: GitHub refuses to start jobs (not merely a full quota).
    public var blocking: Bool?
    /// account-blocked only: the repos whose jobs GitHub refused (full names).
    /// Nil from a daemon older than the field: see `refusedRepos`.
    public var repos: [String]?
    /// disk-floor only: each host whose disk holds jobs (nil = the coordinator)
    /// and for how long without a break. Nil from a daemon older than the field.
    public var holds: [DiskHold]?

    public struct DiskHold: Codable, Sendable, Equatable {
        public var host: String?
        public var forMs: Double?
        public init(host: String?, forMs: Double?) { self.host = host; self.forMs = forMs }
    }

    /// The repos an account block refused jobs on. An older daemon named them
    /// only in its evidence, by short name ("Repos: a, b").
    public var refusedRepos: [String] {
        if let repos { return repos }
        guard let line = evidence?.first(where: { $0.hasPrefix("Repos: ") }) else { return [] }
        return line.dropFirst("Repos: ".count).split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    public init(id: String, tone: Tone, title: String, sentence: String?, evidence: [String]?, next: NextMove?) {
        self.id = id; self.tone = tone; self.title = title
        self.sentence = sentence; self.evidence = evidence; self.next = next
    }
}

public struct Verdict: Codable, Sendable, Equatable {
    public var id: String
    public var tone: Tone
    public var title: String
    public var sentence: String?
    public var evidence: [String]
    public var next: NextMove?
    public var rung: Int?
    public var open: [Finding]

    public init(id: String, tone: Tone, title: String, sentence: String?, evidence: [String],
                next: NextMove?, rung: Int?, open: [Finding]) {
        self.id = id; self.tone = tone; self.title = title; self.sentence = sentence
        self.evidence = evidence; self.next = next; self.rung = rung; self.open = open
    }

    enum CodingKeys: String, CodingKey { case id, tone, title, sentence, evidence, next, rung, open }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        tone = try c.decodeIfPresent(Tone.self, forKey: .tone) ?? .unknown
        title = try c.decode(String.self, forKey: .title)
        sentence = try c.decodeIfPresent(String.self, forKey: .sentence)
        evidence = try c.decodeIfPresent([String].self, forKey: .evidence) ?? []
        next = try c.decodeIfPresent(NextMove.self, forKey: .next)
        rung = try c.decodeIfPresent(Int.self, forKey: .rung)
        open = try c.decodeIfPresent([Finding].self, forKey: .open) ?? []
    }
}

public struct Counts: Codable, Sendable, Equatable {
    public var running: Int
    public var queued: Int
    public var held: Int
    public var runners: Int

    public init(running: Int = 0, queued: Int = 0, held: Int = 0, runners: Int = 0) {
        self.running = running; self.queued = queued; self.held = held; self.runners = runners
    }
}

public struct Vitals: Codable, Sendable, Equatable {
    public var cores: Int?
    public var load1: Double?
    public var memPressure: String?
    public var memFreePct: Double?
    public var swapinsPerSec: Double?
    public var swapUsedMb: Double?
    public var diskFreeGb: Double?
    public var diskTotalGb: Double?
    public var diskFloorGb: Double?
    public var diskFloorEtaMs: Double?
    public var diskRateGbPerHour: Double?
    public var uptimeSec: Double?
    /// System V shared memory (dashboard/lib/shm.js). Absent from daemons
    /// older than the fields and from hosts that could not sample the table.
    public var shmLimit: Int?
    public var shmUsed: Int?
    public var shmOrphaned: Int?
    public var shmLowFree: Int?
    public var shmReaped24h: Int?

    public var loadPerCore: Double? {
        guard let load1, let cores, cores > 0 else { return nil }
        return load1 / Double(cores)
    }

    /// Entries a new Postgres cluster can still take. Orphans count as free:
    /// the next job's hook removes them before its steps start.
    public var shmFree: Int? {
        guard let shmLimit, shmLimit > 0, let shmUsed else { return nil }
        return max(0, shmLimit - shmUsed + (shmOrphaned ?? 0))
    }
}

public struct Host: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var local: Bool?
    public var stale: Bool?
    public var staleForMs: Double?
    public var ghOnly: Bool?
    public var drained: Bool?
    public var vitals: Vitals?
}

public enum RunnerState: String, Codable, Sendable, CaseIterable {
    case hostDown = "host-down"
    case unknown
    case dead
    case misconfigured
    case draining
    case offline
    case settling
    case heldDisk = "held-disk"
    case heldSlot = "held-slot"
    case overdue
    case busy
    case lost
    case idle

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = RunnerState(rawValue: raw) ?? .unknown
    }
}

public struct Job: Codable, Sendable, Equatable {
    public var runId: Int?
    public var repo: String?
    public var workflow: String?
    public var job: String?
    public var startedAt: Double?
    public var elapsedMs: Double?
    public var expectedMs: Double?
    public var overdue: Bool?
    public var url: String?
    public var prNumber: Int?
    public var branch: String?
}

public struct Runner: Codable, Sendable, Equatable, Identifiable {
    public var id: String { name }
    public var name: String
    public var repo: String?
    public var project: String?
    public var host: String
    public var state: RunnerState
    public var detail: String?
    public var since: Double?
    public var lostAt: Double?
    public var job: Job?
}

public struct QueueItem: Codable, Sendable, Equatable, Identifiable {
    public var id: Int
    public var repo: String
    public var project: String?
    public var workflow: String?
    public var queuedMs: Double?
    public var cause: String?
    public var confidence: String?
    public var recommended: String?
    public var evidence: [String]?
    public var url: String?
    public var branch: String?
    public var prNumber: Int?
    public var title: String?
    public var etaStartMs: [Double]?
    public var etaDoneMs: [Double]?
    public var etaBasis: String?
    /// Held on purpose (the night cap): the host caused the wait, not the code.
    public var notYourCode: Bool?

    /// This run will not start without someone acting. The daemon says so in
    /// `etaBasis` (it knows, for example, that a public repo on GitHub-hosted
    /// runners is merely waiting on GitHub); an older daemon without it falls
    /// back to the causes that never clear.
    public var neverStarts: Bool {
        if let b = etaBasis { return b.contains("will not start") }
        return ["runner-down", "unserved", "role-unserved", "label-mismatch", "github-hosted"].contains(cause ?? "")
    }
}

public struct RunRow: Codable, Sendable, Equatable, Identifiable {
    public var id: Int
    public var repo: String
    public var workflow: String?
    public var status: String?
    public var conclusion: String?
    public var branch: String?
    public var sha: String?
    public var prNumber: Int?
    public var event: String?
    public var title: String?
    public var url: String?
    public var startedAt: Double?
    public var updatedAt: Double?
    public var elapsedMs: Double?
    public var expectedMs: Double?
    /// The head commit of `prNumber` when the daemon last fetched this run
    /// (every tick). Nil for push runs, and from a daemon older than 10-06.
    public var prHead: String? = nil
    /// Which attempt of the run this row describes. A re-run keeps the run
    /// id, so this is what tells a failed attempt from its retry. Nil from a
    /// daemon older than 2026-10-11.
    public var runAttempt: Int? = nil

    public var isActive: Bool { status != "completed" }
    /// A pass. Only these three: a finished run with any other conclusion
    /// proves nothing about the commit.
    public var passed: Bool { ["success", "skipped", "neutral"].contains(conclusion ?? "") }
    /// Finished without passing. This includes `cancelled`, which used to count
    /// as neither failed nor active and so rolled up as green. That happened on
    /// shop-web PR #399 (2026-10-02), where both checks timed out in the
    /// admission wait on a saturated host. `action_required`, `stale` and any
    /// conclusion GitHub adds later land here too.
    public var failed: Bool { !isActive && !passed }
    public var cancelled: Bool { conclusion == "cancelled" }

    /// Of two rows for one run, the one describing its latest attempt: the
    /// higher `runAttempt`, else the later `updatedAt`; a tie keeps `a`.
    /// jot-ios PR #181 (2026-10-11): attempt 2 had failed and attempt 3 was
    /// running under the same id, and a wait read attempt 2.
    public static func latest(_ a: RunRow, _ b: RunRow) -> RunRow {
        if let x = a.runAttempt, let y = b.runAttempt, x != y { return y > x ? b : a }
        return (b.updatedAt ?? 0) > (a.updatedAt ?? 0) ? b : a
    }
}

public struct Incident: Codable, Sendable, Equatable, Identifiable {
    public var id: String { key }
    public var key: String
    public var rule: String?
    public var severity: String?
    public var title: String
    public var body: String?
    public var openedAt: Double?
    public var dismissed: Bool?

    public var tone: Tone {
        switch severity {
        case "critical": .critical
        case "warning": .warning
        case "info": .info
        default: .unknown
        }
    }
}

public struct PostureItem: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var title: String
    public var ok: Bool?
    public var detail: String?
    public var fix: String?
    /// "owner" (only a person, maybe blocked by MDM), "command", or "button".
    public var who: String?
}

public struct PostureSummary: Codable, Sendable, Equatable {
    public var checkedAt: Double?
    public var items: [PostureItem]
    public var open: Int?
}

public struct FailureRow: Codable, Sendable, Equatable, Identifiable {
    public var id: Int { runId }
    public var runId: Int
    public var repo: String
    public var workflow: String?
    public var branch: String?
    public var url: String?
    public var cls: String
    public var notYourCode: Bool?
    public var runner: String?
    public var at: Double?

    /// The one-line redirect, matching lib/failures.js.
    public var label: String {
        switch cls {
        case "runner-lost": "Runner lost contact — the host, not the code"
        case "host-broken": "Host needs attention — fix it, then re-run"
        case "account-blocked": "Refused by GitHub — billing, not the code"
        case "account-quota": "Storage quota full — the job ran, publishing failed"
        case "no-runner": "No runner matched — configuration, not the code"
        case "admission-hold": "Timed out while the fleet held it — re-run, not the code"
        case "job-failed": "A step failed"
        default: "Cause not recorded"
        }
    }
}

public struct Admission: Codable, Sendable, Equatable {
    public var mode: String?
    public var limit: Int?
    public var waiting: Int?
}

public struct Tiers: Codable, Sendable, Equatable {
    public var mode: String?
    /// "active" (overflow runners online) or "standby" (drained).
    public var overflow: String?
    public var since: Double?
    public var reason: String?
    public var triggers: [String]?
    public var drainInMs: Double?

    /// One line for `cockpit status`.
    public var line: String {
        var s = "tiers (\(mode ?? "?")): overflow \(overflow ?? "?")"
        if let r = reason, !r.isEmpty { s += " — \(r)" }
        if let d = drainInMs, overflow == "active" { s += "; drains in \(Int((d / 60_000).rounded(.up)))m if it stays quiet" }
        return s
    }
}

/// The night cap: at most `maxBusy` busy CI runners on `host` inside its
/// window (22:00-06:00 local by default). `active` means it is holding jobs.
public struct NightCap: Codable, Sendable, Equatable {
    public var mode: String?
    public var active: Bool?
    public var inWindow: Bool?
    public var window: String?
    public var timeZone: String?
    public var host: String?
    public var maxBusy: Int?
    public var busy: Int?
    public var until: String?
    public var endsAt: Double?
    public var startsAt: Double?
    public var parked: Int?
    public var held: [Int]?
    public var reason: String?

    /// One line for `cockpit status` and `cockpit why`.
    public var line: String {
        let window = (self.window ?? "?").replacingOccurrences(of: "-", with: " to ")
        if active == true {
            let held = self.held?.count ?? 0
            return "night cap: held until \(until ?? "?") — at most \(maxBusy ?? 0) busy CI runners on \(host ?? "the host") from \(window); "
                + "\(busy ?? 0) busy, \(held) run\(held == 1 ? "" : "s") waiting for a slot. Not your code: they start as slots free."
        }
        if inWindow == true, mode == "observe" { return "night cap (observe): would hold \(host ?? "the host") at \(maxBusy ?? 0) busy CI runners now; holds nothing" }
        return "night cap (\(mode ?? "?")): \(window), at most \(maxBusy ?? 0) busy; not in the window"
    }
}

public struct Collector: Codable, Sendable, Equatable {
    public var lastError: String?
    public var failedRepos: Int?
}

public struct RateLimit: Codable, Sendable, Equatable {
    public var remaining: Int?
    public var limit: Int?
}

public enum GlanceError: Error, CustomStringConvertible, Equatable {
    case unsupportedSchema(Int)

    public var description: String {
        switch self {
        case .unsupportedSchema(let s):
            "The daemon speaks glance schema \(s); this cockpit understands \(Glance.supportedSchema). Update the app."
        }
    }
}

public extension Glance {
    static func decode(_ data: Data) throws -> Glance {
        let g = try JSONDecoder().decode(Glance.self, from: data)
        guard g.schema == Glance.supportedSchema else { throw GlanceError.unsupportedSchema(g.schema) }
        return g
    }

    /// This view with `fresh` rows (asked of GitHub since) laid over it:
    /// each run keeps whichever copy is its latest attempt, filed under
    /// `runs` while active and `recent` once finished.
    func overlaying(_ fresh: [RunRow]) -> Glance {
        guard !fresh.isEmpty else { return self }
        var g = self
        var runs = g.runs ?? [], recent = g.recent ?? []
        for f in fresh {
            let held = (runs + recent).first { $0.id == f.id }
            let row = held.map { RunRow.latest($0, f) } ?? f
            runs.removeAll { $0.id == f.id }; recent.removeAll { $0.id == f.id }
            if row.isActive { runs.append(row) } else { recent.insert(row, at: 0) }
        }
        g.runs = runs; g.recent = recent
        return g
    }
}
