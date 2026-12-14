/**
 * dsh-safe-restart — 浏览器半部
 *
 * 从 0.3.0 起这个插件是**完全无感**的：没有设置页、没有按钮。
 * 打补丁、排队、退出后替换、撤销，全部由宿主半部在启动时自动完成。
 *
 * 这里只注册一个空的 client bundle —— package.json 里声明了 dsh.client，
 * 必须有个 apply 导出，否则宿主组装 bundle 时会报错。
 * 故意不注册任何 slot：插件不该在 UI 上留下任何痕迹。
 */
window.__ModuleLoader__.load({
  id: 'dsh-safe-restart',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    var inject = []

    function apply() {
      // 无 UI：托盘项由宿主半部写进 main.js，这里什么都不用做。
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  }
})
