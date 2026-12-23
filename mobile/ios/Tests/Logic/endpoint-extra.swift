import Foundation

// 用生产代码（奶Coo/Models.swift 里的 CooEndpoint）验证地址校验规则。
// 编译：swiftc 奶Coo/Models.swift Tests/Logic/endpoint-extra.swift -o /tmp/eptest

@main
struct EndpointExtraTests {
    static func main() {
    var pass = 0, fail = 0
    func ok(_ name: String, _ cond: Bool) {
        if cond { pass += 1; print("PASS  \(name)") } else { fail += 1; print("FAIL  \(name)") }
    }

    func expectThrow(_ input: String, _ want: CooError, _ name: String) {
        do { _ = try CooEndpoint.normalize(input); fail += 1; print("FAIL  \(name) —— 本该拒绝却通过了：\(input)") }
        catch let e as CooError { ok(name, e.errorDescription == want.errorDescription) }
        catch { fail += 1; print("FAIL  \(name) —— 抛了别的错") }
    }

    func expectOK(_ input: String, _ expect: String, _ name: String) {
        do { let got = try CooEndpoint.normalize(input); ok(name + " → \(got)", got == expect) }
        catch { fail += 1; print("FAIL  \(name) 抛错：\(error)") }
    }

    // 1 合法
    expectOK("http://192.0.2.4:7801", "http://192.0.2.4:7801", "示例 http 地址")
    expectOK("https://example.com", "https://example.com", "https 地址")
    expectOK("  http://a.b:1  ", "http://a.b:1", "前后空格应被裁剪")
    expectOK("HTTP://Host:8080", "http://Host:8080", "大写 scheme 应被小写化")
    expectOK("http://a.b:7801/", "http://a.b:7801", "尾部单个斜杠应被去掉")

    // 2 必须拒绝
    expectThrow("http://user:pass@host", .address, "拒绝带账号密码的地址")
    expectThrow("http://user@host", .address, "拒绝带用户名的地址")
    expectThrow("http://host/path", .address, "拒绝带路径的地址")
    expectThrow("http://host?a=1", .address, "拒绝带查询串的地址")
    expectThrow("http://host#frag", .address, "拒绝带片段的地址")
    expectThrow("ftp://host", .address, "拒绝非 http/https 协议")
    expectThrow("http://", .address, "拒绝空主机")
    expectThrow("", .address, "拒绝空串")
    expectThrow("not a url", .address, "拒绝非 URL")

    // 3 配对链接解析
    func pairOK(_ url: String, _ name: String) {
        do {
            let (addr, code) = try CooEndpoint.parsePairURL(URL(string: url)!)
            ok(name + " → \(addr) / \(code)", addr == "http://192.0.2.4:7801" && code == "abc")
        } catch { fail += 1; print("FAIL  \(name)：\(error)") }
    }
    pairOK("coomilk://pair?endpoint=http://192.0.2.4:7801&code=abc", "正常配对链接")

    func pairThrow(_ url: String, _ name: String) {
        do { _ = try CooEndpoint.parsePairURL(URL(string: url)!); fail += 1; print("FAIL  \(name) —— 本该拒绝") }
        catch let e as CooError { ok(name, e.errorDescription == CooError.pairing.errorDescription) } catch { fail += 1; print("FAIL  \(name)") }
    }
    pairThrow("coomilk://pair?code=abc", "缺 endpoint 的配对链接")
    pairThrow("coomilk://pair?endpoint=http://a.b:1", "缺 code 的配对链接")
    pairThrow("coomilk://other?endpoint=http://a.b:1&code=abc", "host 不是 pair")
    pairThrow("https://pair?endpoint=http://a.b:1&code=abc", "scheme 不是 coomilk")
    do {
        _ = try CooEndpoint.parsePairURL(URL(string: "coomilk://pair?endpoint=http://user:p@a.b:1&code=abc")!)
        fail += 1; print("FAIL  配对链接里的地址带凭据 —— 本该被拒")
    } catch { ok("配对链接里的地址带凭据（拒绝，错误=正在校验）", true) }

    print("\n结果：\(pass) 通过 / \(fail) 失败")
    if fail > 0 { exit(1) }
    }
}
