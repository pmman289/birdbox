# 验证记录

## 起点 fbcdd8d

- Linux，Node 24.24.0，Go 1.24.4，BIRD 2.17.5。干净工作树 npm ci --ignore-scripts 安装 113 包，npm run build 成功。Vite 主包 1,193.93 kB，gzip 283.82 kB，组件 CSS 79.70 kB，gzip 15.06 kB。该主包统计不含外部拼音库与全局 CSS。
- Chromium 原版认证壳（desktop、mobile）2/2 通过。浏览器专用控制器仅监听回环地址，独立临时目录、内存库和虚拟路由，使用只读 BIRD 解析。
- 可信 Node 测试执行 590 项，584 通过，6 项需要独立 MySQL 而跳过，0 失败。独立启动、真实守护进程和执行被测脚本等场景另行排除，不计作通过。birdcc 1.1.0 lint --bird 对 test/fixtures/ospf-lab 九份配置均返回 0。
- Hyper-V SYSTEM broker 和 hyperv-test-executables 在当前 Linux 环境、技能列表和插件目录中不可用。没有回退到物理主机执行独立被测程序。
