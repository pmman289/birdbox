import type { BirdExtension } from "@birdbox/contracts/inventory";

export type Fragment = Exclude<keyof BirdExtension, "nodeId">;
export const fragments = {
  preamble: { title: "前置声明", limit: 64, help: "放在托管表声明之后、资源之前。适合附加路由表、常量、过滤器、函数或模板。" },
  epilogue: { title: "后置协议", limit: 128, help: "放在生成的资源和协议之后。可引用之前定义的符号。不要重复声明已有实例。" },
  bfdBody: { title: "BFD 参数", limit: 16, help: "填写 birdbox_bfd 实例内的参数，不要包裹 protocol bfd。清空后恢复自动配置。" },
} as const;

export const examples: Record<Fragment, Record<string, string>> = {
  preamble: {
    "独立路由表": "ipv4 table lab_v4;\nipv6 table lab_v6;",
    "前缀过滤器": "filter lab_import {\n  if net ~ [192.0.2.0/24+] then accept;\n  reject;\n}",
    "BGP 模板": "template bgp lab_template {\n  local as 64512;\n  ipv4 { import none; export none; };\n}",
    "系统日志": "log syslog { warning, error, fatal };",
  },
  epilogue: {
    RIP: `protocol rip lab_rip {
  disabled;
  ipv4 { import none; export none; };
  interface "bb-lab*";
}`,
    Babel: `protocol babel lab_babel {
  disabled;
  ipv6 { import none; export none; };
  interface "bb-lab*" { type wired; };
}`,
    RAdv: `protocol radv lab_radv {
  disabled;
  interface "bb-lab*" { managed yes; };
}`,
    "BMP（需模块）": `protocol bmp lab_bmp {
  disabled;
  station address ip 192.0.2.1 port 1790;
  monitoring rib in post_policy;
}`,
    "静态协议": `protocol static lab_static {
  disabled;
  ipv4 { import all; export none; };
  route 192.0.2.0/24 blackhole;
}`,
  },
  bfdBody: {
    "单跳接口": `interface "bb-lab*" {
  min rx interval 250 ms;
  min tx interval 250 ms;
  multiplier 3;
};`,
    "多跳参数": "multihop {\n  min rx interval 500 ms;\n  min tx interval 500 ms;\n  multiplier 5;\n};",
  },
};

export function bundleText(data: { config: string; resources: { name: string; config: string }[] }) {
  return [data.config, ...data.resources.map(file => `\n# 文件 ${file.name}\n${file.config}`)].join("\n");
}
