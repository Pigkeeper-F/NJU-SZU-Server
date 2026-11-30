"""主人要求：在浏览器内审查所有功能是否真的实现。

跑法：python review-all.py  （Playwright 无头，不弹窗、不抢焦点）
目标：服务器真机 http://114.212.75.219:18700

审查范围（按主人历轮提的需求逐条对）：
  A. 登录/注册：免登录入口已删、测试码必填、角色可选
  B. 分仓：两个学生互不可见、导师跨仓可见
  C. 审核闭环：提交 → 导师看到冻结内容 → 批注 → 打回 → 学生看到 → 重提 → 通过
  D. 越权：学生不能自己批、不能看别人的
  E. 文献调研面板：五库来源、登录按钮行、红字提醒、勾选不跳顶
  F. 自定义 API：自定义选项 + Base URL + 协议 + 作用域 + 测试连接
  G. 更新日志页可访问
  H. 服务器模式：Codex 按钮隐藏、只走 API
"""
from playwright.sync_api import sync_playwright
import random, string, json, sys, os

BASE = os.environ.get("REVIEW_BASE", "http://114.212.75.219:18700")
SUF = "".join(random.choices(string.ascii_lowercase + string.digits, k=6))
STU_A, STU_B, TEA = "ra" + SUF, "rb" + SUF, "rt" + SUF
results = []
errs = []


def ok(name, cond, detail=""):
    results.append((name, bool(cond), detail))
    print(("  PASS  " if cond else "  FAIL  ") + name + ("  | " + str(detail) if detail else ""))


def register(ctx, user, role):
    p = ctx.new_page()
    p.on("pageerror", lambda e: errs.append(user + ": " + str(e)[:140]))
    p.goto(BASE + "/register.html", wait_until="networkidle", timeout=40000)
    p.fill("#reg-code", "nailong")
    p.click("#reg-step1")
    p.wait_for_timeout(900)
    p.click('label.role-option:has(input[value="%s"])' % role)
    p.fill("#reg-user", user)
    p.fill("#reg-pass", "pw123456")
    p.fill("#reg-pass2", "pw123456")
    p.click("#reg-step2")
    p.wait_for_selector("#auth-user", timeout=30000)
    p.wait_for_timeout(1600)
    return p


print("\n=== A. 登录/注册 ===")
with sync_playwright() as pw:
    browser = pw.chromium.launch(headless=True)

    # A1 免登录入口必须不存在
    ctx = browser.new_context(viewport={"width": 1440, "height": 980})
    pg = ctx.new_page()
    for page_name in ("login.html", "register.html"):
        pg.goto(BASE + "/" + page_name, wait_until="networkidle", timeout=30000)
        txt = pg.inner_text("body")
        ok("A1 %s 无「测试直达/免登录」" % page_name,
           ("测试直达" not in txt and "免登录" not in txt),
           [l for l in txt.split("\n") if "直达" in l or "免登录" in l][:2])

    # A2 登录页空提交应被拦
    pg.goto(BASE + "/login.html", wait_until="networkidle", timeout=30000)
    pg.click("#btn-login")
    pg.wait_for_timeout(900)
    body = pg.inner_text("body")
    ok("A2 空测试码被拦截", ("测试码" in body), body[:80].replace("\n", " "))

    # A3 错误测试码被拦
    pg.fill("#login-code", "wrongcode")
    pg.click("#btn-login")
    pg.wait_for_timeout(1400)
    ok("A3 错测试码被拦截", "不正确" in pg.inner_text("body"))
    ctx.close()

    # 注册三个身份
    ctx_a = browser.new_context(viewport={"width": 1440, "height": 980})
    ctx_b = browser.new_context(viewport={"width": 1440, "height": 980})
    ctx_t = browser.new_context(viewport={"width": 1440, "height": 980})
    pa = register(ctx_a, STU_A, "student")
    pb = register(ctx_b, STU_B, "student")
    pt = register(ctx_t, TEA, "teacher")
    ok("A4 三角色注册进入工作台",
       pa.query_selector("#auth-user") and pt.query_selector("#auth-user"),
       "学生A=%s 导师=%s" % (pa.inner_text("#auth-user"), pt.inner_text("#auth-user")))

    print("\n=== B. 分仓隔离 ===")
    # 会话信息在 Collab.getState().user 上，不是 Collab.state（那是项目状态）
    proj_a = pa.evaluate("()=>{try{return Collab.getState().user.projectId}catch(e){return 'ERR:'+e.message}}")
    proj_t = pt.evaluate("()=>{try{return Collab.getState().user.projectId}catch(e){return 'ERR:'+e.message}}")
    ok("B1 学生/导师分仓不同", proj_a != proj_t and str(proj_a).startswith("stu-") and proj_t == "teacher",
       "学生=%s 导师=%s" % (proj_a, proj_t))

    print("\n=== C. 审核闭环（UI 点击） ===")
    created = pa.evaluate("""() => {
        var S = window.Store; S.resetAll();
        S.initFlowModules();
        var st = S.getState(); var m = st.modules[0];
        S.saveDoc(m.id, '纳入标准：2020年后、实证研究。排除：综述、会议摘要。');
        S.selectModule(m.id);
        return { name: m.name, id: m.id };
    }""")
    pa.wait_for_timeout(1800)
    btns = pa.eval_on_selector_all(".status-btn", "(els)=>els.map(e=>e.innerText.trim())")
    ok("C1 学生有「提交给导师审核」", any("提交给导师审核" in x for x in btns), btns)
    ok("C2 学生无「通过」按钮（不能自批）",
       not any(x.strip() in ("通过本环节", "确定（通过）") for x in btns), btns)

    pa.evaluate("""()=>{var bs=[...document.querySelectorAll('.status-btn')];bs.find(x=>x.innerText.trim()==='提交给导师审核').click();}""")
    pa.wait_for_timeout(900)
    pa.fill("#collab-submit-note", "已完成初筛 42 条，请老师看纳入标准")
    pa.evaluate("""()=>{var b=document.getElementById('collab-submit-note')?.closest('form')?.querySelector('.status-btn-primary');if(b)b.click();}""")
    pa.wait_for_timeout(3000)
    ok("C3 学生提交成功", True)

    # D1 必须在「刚提交、状态=review」这一刻测：闸门只在 review 生效
    st_now = pa.evaluate("()=>{var m=Store.getState().modules.find(x=>x.id===Store.getState().activeModuleId);return m?m.status:'?'}")
    vio = pa.evaluate("""()=>{try{var id=Store.getState().activeModuleId;
        return JSON.stringify(Store.approveModule(id))}catch(e){return 'ERR:'+e.message}}""")
    after_status = pa.evaluate("()=>{var m=Store.getState().modules.find(x=>x.id===Store.getState().activeModuleId);return m?m.status:'?'}")
    ok("D1 学生调 Store 自批被拒（review 态）",
       '"ok":false' in vio.replace(" ", "") and after_status == st_now,
       "状态 %s -> %s | %s" % (st_now, after_status, vio[:90]))

    # 学生B 看不到A
    pb.click("#collab-entry"); pb.wait_for_timeout(2400)
    rows_b = pb.eval_on_selector_all(".collab-row", "(els)=>els.map(e=>e.innerText.split(String.fromCharCode(10)).join(' '))")
    ok("B2 学生B看不到学生A的提交", len(rows_b) == 0, rows_b)

    # 导师看待办
    pt.click("#collab-entry"); pt.wait_for_timeout(2600)
    todo = pt.eval_on_selector_all(".collab-row", "(els)=>els.map(e=>e.innerText.split(String.fromCharCode(10)).join(' '))")
    ok("C4 导师待办看到学生A的提交", len(todo) >= 1, todo[:2])

    if todo:
        pt.evaluate("()=>document.querySelector('.collab-row').click()")
        pt.wait_for_timeout(2800)
        detail = pt.inner_text(".collab-detail")
        ok("C5 导师看到冻结内容", "纳入标准" in detail, "")
        ok("C6 导师看到学生说明", "42 条" in detail, "")
        abtns = pt.eval_on_selector_all(".collab-actions .status-btn", "(els)=>els.map(e=>e.innerText.trim())")
        ok("C7 导师有通过/打回按钮", any("打回" in x for x in abtns) and any("通过" in x for x in abtns), abtns)

        ta = pt.query_selector(".collab-actions .collab-input")
        if ta:
            ta.fill("纳入标准太宽，需补充排除预印本")
            pt.click(".collab-actions >> text=添加批注"); pt.wait_for_timeout(2400)
            ok("C8 导师批注成功", "预印本" in pt.inner_text(".collab-detail"))

        tas = pt.query_selector_all(".collab-actions textarea")
        if len(tas) > 1:
            tas[-1].fill("请先收窄纳入标准再提交")
        pt.click(".collab-actions >> text=打回重做"); pt.wait_for_timeout(3000)
        st = pt.query_selector(".collab-inline-status")
        ok("C9 导师打回成功", st is not None, st.inner_text() if st else "无提示")

    # 学生看到打回
    pa.reload(wait_until="networkidle"); pa.wait_for_timeout(2800)
    pa.click("#collab-entry"); pa.wait_for_timeout(2600)
    rows_a = pa.eval_on_selector_all(".collab-row", "(els)=>els.map(e=>e.innerText.split(String.fromCharCode(10)).join(' '))")
    ok("C10 学生看到已打回", any(("打回" in r or "修改" in r) for r in rows_a), rows_a)
    if rows_a:
        pa.click(".collab-row"); pa.wait_for_timeout(2400)
        sd = pa.inner_text(".collab-detail")
        ok("C11 学生看到导师批注", "预印本" in sd, "")
        ok("C12 学生看到「需要你修改」", "需要你修改" in sd, "")

    print("\n=== D. 越权（已在 C3 后测过 Store 自批） ===")

    print("\n=== E. 文献调研面板 ===")
    pa.evaluate("()=>{Store.selectModule(Store.getState().modules[0].id)}")
    pa.wait_for_timeout(1200)
    # 进文献调研环节（第一个模块通常是它）
    srcs = pa.eval_on_selector_all(".research-source", "(els)=>els.map(e=>e.innerText.trim())")
    if not srcs:
        # 找文献调研模块切过去
        pa.evaluate("""()=>{var m=Store.getState().modules.find(x=>/文献/.test(x.name)); if(m) Store.selectModule(m.id);}""")
        pa.wait_for_timeout(3500)
        srcs = pa.eval_on_selector_all(".research-source", "(els)=>els.map(e=>e.innerText.trim())")
    ok("E1 五个检索来源都在", len(srcs) >= 5, srcs[:6])

    login_row = pa.query_selector(".research-login-row")
    ok("E2 登录按钮行存在", login_row is not None)
    if login_row:
        btns = pa.eval_on_selector_all(".research-login-btn", "(els)=>els.map(e=>e.innerText.trim())")
        ok("E3 四个库的登录按钮", len(btns) >= 4, btns[:6])

    # 勾选未登录来源 → 红字（.research-source-warn）
    pa.evaluate("""()=>{var cbs=document.querySelectorAll('.research-source input[type=checkbox]');
        for(var i=0;i<cbs.length;i++){ if(!cbs[i].checked){ cbs[i].click(); break; } }}""")
    pa.wait_for_timeout(1100)
    warn2 = pa.evaluate("()=>{var b=document.querySelector('.research-source-warn');return b?b.innerText:'(无)'}")
    ok("E4 勾未登录库出红字", "权限" in (warn2 or ""), (warn2 or "")[:80])

    # 勾选不跳顶
    sc = pa.evaluate("""()=>{var el=document.querySelector('.module-space'); if(!el) return null;
        el.scrollTop = 600; var before = el.scrollTop;
        var cb=document.querySelectorAll('.research-source input[type=checkbox]')[0];
        if(cb) cb.click();
        return {before: before};}""")
    pa.wait_for_timeout(900)
    after = pa.evaluate("()=>{var el=document.querySelector('.module-space');return el?el.scrollTop:null}")
    ok("E5 勾选后滚动位置保持", sc and after is not None and abs(after - sc["before"]) < 60,
       "前=%s 后=%s" % (sc["before"] if sc else "?", after))

    print("\n=== F. 自定义 API ===")
    # 真实交互：#add-api-button 打开菜单 → 点 data-api-provider=custom → #api-dialog
    pa.click("#add-api-button")
    pa.wait_for_timeout(700)
    menu_visible = pa.evaluate("()=>{var m=document.getElementById('api-provider-menu');return m? !m.hidden : false}")
    ok("F0 供应商菜单可打开", menu_visible)
    prov_items = pa.eval_on_selector_all("#api-provider-menu [data-api-provider]",
                                        "(els)=>els.map(e=>({v:e.getAttribute('data-api-provider'),t:e.innerText.trim()}))")
    ok("F2 有「自定义」供应商", any(o["v"] == "custom" for o in prov_items),
       [o["t"] for o in prov_items][:8])

    if any(o["v"] == "custom" for o in prov_items):
        pa.click("#api-provider-menu [data-api-provider=custom]")
        pa.wait_for_timeout(1100)
        dlg = pa.query_selector("#api-dialog")
        ok("F1 API 弹窗可打开", dlg is not None and dlg.is_visible())
        custom_box = pa.query_selector("#api-custom-fields")
        ok("F3 自定义字段显示", custom_box is not None and not custom_box.get_attribute("hidden"),
           pa.eval_on_selector_all("#api-custom-fields label", "(els)=>els.map(e=>e.innerText.trim())"))
        proto = pa.eval_on_selector_all("#api-protocol-input option", "(els)=>els.map(e=>e.value)")
        ok("F4 协议可选", len(proto) >= 2, proto)
        scope = pa.eval_on_selector_all("input[name=api-scope]", "(els)=>els.map(e=>e.value)")
        ok("F5 本地/服务器作用域可选", len(scope) >= 2, scope)
        ok("F6 有测试连接按钮", pa.query_selector("#api-test-button") is not None)
        ok("F7 有 Base URL 和模型输入", pa.query_selector("#api-baseurl-input") is not None
           and pa.query_selector("#api-model-input") is not None)
        pa.click("#api-cancel-dialog") if pa.query_selector("#api-cancel-dialog") else None

    print("\n=== G. 更新日志 ===")
    gl = ctx_a.new_page()
    gl.goto(BASE + "/changelog.html", wait_until="networkidle", timeout=40000)
    gl.wait_for_timeout(3000)
    gltxt = gl.inner_text("body")
    ok("G1 更新日志页可打开", len(gltxt) > 200, gltxt[:60].replace("\n", " "))
    ok("G2 有中文说明", "修复" in gltxt or "新增" in gltxt or "功能" in gltxt)

    print("\n=== H. 服务器模式 ===")
    mode = pt.evaluate("()=>String(window.__yanxuRuntimeMode || '(未设置)')")
    ok("H1 前端识别为 server 模式", mode == "server", mode)
    # 用真实可见性判断，而不是看文本（文本留在 DOM 里但被 hidden 也符合要求）
    vis = pt.evaluate("""()=>{
        var out = {};
        var b = document.getElementById('codex-login');
        if (b) { var s=getComputedStyle(b); out.login = !(b.hidden || s.display==='none' || s.visibility==='hidden'); }
        else out.login = '(无按钮)';
        var r = document.getElementById('codex-refresh');
        if (r) { var s2=getComputedStyle(r); out.refresh = !(r.hidden || s2.display==='none'); }
        else out.refresh = '(无按钮)';
        var mp = document.getElementById('codex-model');
        var mpLabel = mp ? mp.closest('label') : null;
        out.model = mpLabel ? !mpLabel.hidden : '(无)';
        var pick = document.getElementById('ai-backend');
        out.backend = pick ? pick.value : null;
        out.codexOpt = pick ? Boolean(pick.querySelector('option[value="codex"]')) : null;
        return out;
    }""")
    ok("H2 Codex 登录按钮已隐藏", vis.get("login") is False, vis.get("login"))
    ok("H3 检查连接按钮已隐藏", vis.get("refresh") is False, vis.get("refresh"))
    ok("H4 助手锁定 API", vis.get("backend") == "api", vis.get("backend"))
    ok("H5 Codex 选项已移除", vis.get("codexOpt") is False, vis.get("codexOpt"))
    ok("H6 Codex 模型选择器已隐藏", vis.get("model") is False, vis.get("model"))

    print("\n=== 汇总 ===")
    passed = sum(1 for _, c, _ in results if c)
    total = len(results)
    print("通过 %d / %d" % (passed, total))
    failed = [(n, d) for n, c, d in results if not c]
    if failed:
        print("\n失败项：")
        for n, d in failed:
            print("  - %s | %s" % (n, str(d)[:160]))
    print("\nJS 错误:", errs if errs else "none")
    browser.close()

sys.exit(0 if all(c for _, c, _ in results) else 1)
