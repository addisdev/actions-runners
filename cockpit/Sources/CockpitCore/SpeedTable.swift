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

    public var days: Int
    public var since: Double
    public var until: Double
    public var measures: [Measure]
    public var lanes: [String: Lane]
    public var jobHoursByTrigger: [String: Double]?
    public var notes: [String]?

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
        if let byTrig = jobHoursByTrigger, !byTrig.isEmpty {
            let parts = byTrig.sorted { $0.value > $1.value }.map { "\($0.key) \(num($0.value))" }
            out.append("job-hours by trigger: " + parts.joined(separator: ", "))
        }
        for n in notes ?? [] { out.append(n) }
        return out.joined(separator: "\n")
    }
}
