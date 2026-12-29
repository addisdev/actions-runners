import Foundation

/// GET /api/speed: the CI speed plan's measures (CI-SPEED-PLAN-2026-12 section 0)
/// over a window, from the dashboard's database: heavy-lane slot-hours, hours
/// waited and the wait p90 from the deduplicated slot log, scheduled job-hours
/// that start in the Eastern working day, push job-hours on default branches and
/// release runs from tag pushes. `cockpit speed` prints it so the owner can
/// re-measure in one command.
public struct SpeedTable: Codable, Sendable, Equatable {
    public struct Measure: Codable, Sendable, Equatable {
        public var id: String
        public var label: String
        public var value: Double?
        public var unit: String
        public var target: Double?
        public var met: Bool?
        public var detail: String?
    }

    public struct Split: Codable, Sendable, Equatable {
        public var admits: Int
        public var slotHours: Double
        public var waitHours: Double
    }

    public struct Lane: Codable, Sendable, Equatable {
        public var admits: Int
        public var slotHours: Double
        public var waitHours: Double
        public var waitP50Min: Double?
        public var waitP90Min: Double?
        public var heldOverMinute: Int?
        public var byHost: [String: Split]?
        public var byTrigger: [String: Split]?
    }

    /// The weekly lane-pin check (CI speed plan S1): heavy jobs whose p90 run is
    /// under 90 s, light jobs whose median is over 3 min.
    public struct LanePins: Codable, Sendable, Equatable {
        public struct Pin: Codable, Sendable, Equatable {
            public var pattern: String
            public var n: Int
            public var p50S: Double?
            public var p90S: Double?
            public var source: String?
        }
        public var checkedAt: Double
        public var heavyShort: [Pin]
        public var lightLong: [Pin]
    }

    /// The wait before a runner takes a job (jobs.queued_ms), by the labels the
    /// job asked for: a label too few runners carry queues here, not in a lane.
    public struct RunnerQueue: Codable, Sendable, Equatable {
        public struct ByLabels: Codable, Sendable, Equatable {
            public var labels: String
            public var jobs: Int
            public var queueHours: Double
            public var runHours: Double
            public var avgMin: Double?
        }
        public var jobs: Int
        public var queueHours: Double
        public var runHours: Double
        public var p90Min: Double?
        public var byLabels: [ByLabels]
    }

    /// Pull request commits whose first CI run ended green
    /// (dashboard/lib/first-push.js has the definition).
    public struct FirstPush: Codable, Sendable, Equatable {
        public struct Repo: Codable, Sendable, Equatable {
            public var repo: String
            public var commits: Int
            public var green: Int
            public var red: Int
            public var greenPct: Double?
            public var replaced: Int
        }
        public var commits: Int
        public var green: Int
        public var red: Int
        public var greenPct: Double?
        public var replaced: Int
        public var notTheCode: Int
        public var unfinished: Int
        public var noFirstResult: Int
        public var failedThenCancelled: Int
        public var byRepo: [Repo]
    }

    public var days: Int
    public var since: Double
    public var until: Double
    public var measures: [Measure]
    public var lanes: [String: Lane]
    public var jobHoursByTrigger: [String: Double]?
    public var notes: [String]?
    public var lanePins: LanePins?
    public var runnerQueue: RunnerQueue?
    public var firstPush: FirstPush?

    public static func decode(_ data: Data) throws -> SpeedTable {
        try JSONDecoder().decode(SpeedTable.self, from: data)
    }

    /// The table as the command line prints it.
    public func text() -> String {
        func num(_ v: Double?) -> String {
            guard let v else { return "–" }
            return v == v.rounded() ? String(Int(v)) : String(format: "%.1f", v)
        }
        func pad(_ s: String, _ w: Int) -> String { String(repeating: " ", count: max(0, w - s.count)) + s }
        func padR(_ s: String, _ w: Int) -> String { s + String(repeating: " ", count: max(0, w - s.count)) }
        let day = DateFormatter()
        day.dateFormat = "yyyy-MM-dd"
        day.timeZone = TimeZone(identifier: "America/New_York")
        let from = day.string(from: Date(timeIntervalSince1970: since / 1000))
        let to = day.string(from: Date(timeIntervalSince1970: until / 1000))
        var out = ["CI speed, \(from) to \(to) (\(days) day\(days == 1 ? "" : "s"))"]
        out.append("  " + padR("measure", 50) + pad("value", 9) + pad("target", 9))
        for m in measures {
            let mark = m.met == nil ? " " : (m.met! ? "✓" : "✗")
            let unit = m.unit == "runs" ? "" : " \(m.unit)"
            var line = mark + " " + padR(m.label, 50) + pad(num(m.value) + unit, 9) + pad(num(m.target) + unit, 9)
            if let d = m.detail { line += "  (\(d))" }
            out.append(line)
        }
        if let fp = firstPush, fp.commits > 0 {
            out.append("first push green: \(num(fp.greenPct))% (\(fp.green) of \(fp.green + fp.red)); outside the share: \(fp.replaced) replaced before a result, \(fp.notTheCode) not the code, \(fp.unfinished) unfinished, \(fp.noFirstResult) no first result")
            if fp.failedThenCancelled > 0 {
                out.append("  \(fp.failedThenCancelled) commit(s) not counted red had a job fail in a run that was then cancelled")
            }
            for r in fp.byRepo {
                out.append("  \(r.repo): \(num(r.greenPct))% (\(r.green) of \(r.green + r.red)), \(r.replaced) replaced, \(r.commits) commits")
            }
        }
        for name in ["heavy", "light"] {
            guard let l = lanes[name] else { continue }
            out.append("\(name) lane: \(l.admits) admits, \(num(l.slotHours)) slot-h run, \(num(l.waitHours)) h waited, wait p50 \(num(l.waitP50Min)) min, p90 \(num(l.waitP90Min)) min")
            if let hosts = l.byHost, hosts.count > 1 || name == "heavy" {
                let parts = hosts.sorted { $0.value.slotHours > $1.value.slotHours }
                    .map { "\($0.key) \(num($0.value.slotHours))/\(num($0.value.waitHours))" }
                out.append("  by host (slot-h/waited h): " + parts.joined(separator: ", "))
            }
            if name == "heavy", let trig = l.byTrigger {
                let parts = trig.sorted { $0.value.slotHours > $1.value.slotHours }
                    .map { "\($0.key) \(num($0.value.slotHours))/\(num($0.value.waitHours))" }
                out.append("  by trigger (slot-h/waited h): " + parts.joined(separator: ", "))
            }
        }
        if let rq = runnerQueue, !rq.byLabels.isEmpty {
            out.append("runner queue by labels asked for (h queued/h run, avg wait):")
            for r in rq.byLabels {
                out.append("  \(r.labels): \(num(r.queueHours))/\(num(r.runHours)), \(num(r.avgMin)) min over \(r.jobs) jobs")
            }
        }
        if let byTrig = jobHoursByTrigger, !byTrig.isEmpty {
            let parts = byTrig.sorted { $0.value > $1.value }.map { "\($0.key) \(num($0.value))" }
            out.append("job-hours by trigger: " + parts.joined(separator: ", "))
        }
        if let pins = lanePins {
            let checked = day.string(from: Date(timeIntervalSince1970: pins.checkedAt / 1000))
            if pins.heavyShort.isEmpty && pins.lightLong.isEmpty {
                out.append("lane pins (checked \(checked)): every job is in the right lane")
            } else {
                out.append("lane pins (checked \(checked)):")
                if !pins.heavyShort.isEmpty {
                    out.append("  heavy, p90 under 90 s: add to FLEET_ADMIT_LIGHT_PATTERNS: " + pins.heavyShort.map(\.pattern).joined(separator: " "))
                }
                for p in pins.lightLong {
                    out.append("  light, median \(num(p.p50S.map { $0 / 60 })) min: " + (p.source == "pattern" ? "remove \(p.pattern) from FLEET_ADMIT_LIGHT_PATTERNS" : "pin \(p.pattern) heavy"))
                }
            }
        }
        for n in notes ?? [] { out.append(n) }
        return out.joined(separator: "\n")
    }
}
