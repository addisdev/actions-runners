import Foundation
import Testing
@testable import CockpitCore

@Suite struct HostHistoryTests {
    let json = """
    {"days":2,"since":0,"until":1,"hosts":[{"id":"mac-2","days":[
      {"day":"2026-12-28","samples":2880,"memFreePctP10":31,"swapSamples":0,"swapinsPerSecP50":null,"swapinsPerSecP90":null,
       "swapUsedMbP50":null,"diskFreeGbP10":89.9,"busyAvg":2.4},
      {"day":"2026-12-29","samples":1200,"memFreePctP10":25,"swapSamples":1200,"swapinsPerSecP50":0,"swapinsPerSecP90":12.5,
       "swapUsedMbP50":16589,"diskFreeGbP10":92.6,"busyAvg":3}]}]}
    """

    @Test func printsOneLinePerHostAndDay() throws {
        let lines = try HostHistory.decode(Data(json.utf8)).text().split(separator: "\n").map(String.init)
        #expect(lines[1] == "mac-2")
        #expect(lines[3] == "  2026-12-28     2880           31%               –    –              –        89.9 GB       2.4")
        #expect(lines[4] == "  2026-12-29     1200           25%             0.0 12.5        16.2 GB        92.6 GB       3.0")
    }

    @Test func saysWhenThereIsNothing() throws {
        let t = try HostHistory.decode(Data(#"{"days":7,"hosts":[]}"#.utf8))
        #expect(t.text().contains("no samples in the window"))
    }
}
