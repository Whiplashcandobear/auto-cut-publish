#!/usr/bin/env python3
"""pkg-config shim（最小实现）——brew 在本环境被 sandbox-exec 硬拦的替代品。

仅覆盖 cargo 构建 ffmpeg-sys-the-third 所需的调用面：
  --libs --cflags <name>...   --modversion <name>   --exists <name>
  --atleast-version=/--exact-version=/--max-version= <name>
  --variable=<var> <name>     --static
搜索路径：homebrew ffmpeg keg + homebrew 主 pkgconfig 目录。
"""
import os
import re
import sys

PCDIRS = [
    "/opt/homebrew/opt/ffmpeg/lib/pkgconfig",
    "/opt/homebrew/lib/pkgconfig",
    "/usr/local/lib/pkgconfig",
    "/usr/lib/pkgconfig",
]
VARS_DEFAULT = {"prefix": "/usr/local", "exec_prefix": "${prefix}",
                "libdir": "${exec_prefix}/lib", "includedir": "${prefix}/include"}


def find_pc(name):
    for d in PCDIRS:
        p = os.path.join(d, name + ".pc")
        if os.path.isfile(p):
            return p
    return None


def parse_pc(path):
    variables = dict(VARS_DEFAULT)
    fields = {}
    reqs, reqs_private = [], []
    for line in open(path, encoding="utf-8", errors="replace"):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        m = re.match(r"^([A-Za-z0-9_.]+)\s*=\s*(.*)$", line)
        if m and m.group(1) in ("prefix", "exec_prefix", "libdir", "includedir"):
            variables[m.group(1)] = m.group(2)
            continue
        m = re.match(r"^([A-Za-z0-9_.]+)\s*:\s*(.*)$", line)
        if not m:
            continue
        key, val = m.group(1), m.group(2).strip()
        if key == "Requires":
            reqs += [re.split(r"[<>=]", t)[0] for t in val.replace(",", " ").split()]
        elif key == "Requires.private":
            reqs_private += [re.split(r"[<>=]", t)[0] for t in val.replace(",", " ").split()]
        else:
            fields[key] = val
    return variables, fields, reqs, reqs_private


def expand(s, variables):
    for _ in range(5):
        prev = s
        for k, v in variables.items():
            s = s.replace("${" + k + "}", v)
        if s == prev:
            break
    return s


def collect(name, seen, static, out_libs, out_cflags):
    if name in seen:
        return True
    seen.add(name)
    if name in ("pkg-config", "pkgconf"):
        return True  # 自引用：无 .pc，静默通过
    pc = find_pc(name)
    if not pc:
        return False
    variables, fields, reqs, reqs_private = parse_pc(pc)
    ok = all(collect(r, seen, static, out_libs, out_cflags) for r in reqs)
    if static:
        for r in reqs_private:
            collect(r, seen, static, out_libs, out_cflags)
    if static and "Libs.private" in fields:
        out_libs.append(expand(fields["Libs.private"], variables))
    if "Libs" in fields:
        out_libs.append(expand(fields["Libs"], variables))
    if "Cflags" in fields:
        out_cflags.append(expand(fields["Cflags"], variables))
    return ok


def version_of(name):
    pc = find_pc(name)
    if not pc:
        return None
    _, fields, _, _ = parse_pc(pc)
    return fields.get("Version")


def vercmp(a, b):
    def key(v):
        return [int(x) if x.isdigit() else x for x in re.split(r"[.\-+]", v)]
    ka, kb = key(a), key(b)
    for i in range(max(len(ka), len(kb))):
        x = ka[i] if i < len(ka) else 0
        y = kb[i] if i < len(kb) else 0
        if isinstance(x, int) and isinstance(y, int):
            if x != y:
                return -1 if x < y else 1
        else:
            if str(x) != str(y):
                return -1 if str(x) < str(y) else 1
    return 0


def main(argv):
    args = argv[1:]
    static = False
    want_libs = want_cflags = False
    action = "flags"
    want_version = None
    var_name = None
    names = []
    for a in args:
        if a == "--static":
            static = True
        elif a in ("--libs", "--libs-only-L", "--libs-only-l", "--libs-only-other"):
            want_libs = True
        elif a in ("--cflags", "--cflags-only-I", "--cflags-only-other"):
            want_cflags = True
        elif a == "--modversion":
            action = "modversion"
        elif a == "--exists":
            action = "exists"
        elif a.startswith("--atleast-version="):
            action, want_version = "vercmp_ge", a.split("=", 1)[1]
        elif a.startswith("--exact-version="):
            action, want_version = "vercmp_eq", a.split("=", 1)[1]
        elif a.startswith("--max-version="):
            action, want_version = "vercmp_le", a.split("=", 1)[1]
        elif a.startswith("--variable="):
            action, var_name = "variable", a.split("=", 1)[1]
        elif a == "--print-variables":
            action = "print-variables"
        elif a.startswith("--"):
            pass  # 其余开关忽略
        else:
            names.append(a)

    if not names:
        return 1

    if action == "exists":
        ok = all(find_pc(n) or n in ("pkg-config", "pkgconf") for n in names)
        return 0 if ok else 1

    if action == "modversion":
        v = version_of(names[-1])
        if v is None:
            return 1
        print(v)
        return 0

    if action in ("vercmp_ge", "vercmp_eq", "vercmp_le"):
        v = version_of(names[-1])
        if v is None:
            return 1
        c = vercmp(v, want_version)
        ok = {"vercmp_ge": c >= 0, "vercmp_eq": c == 0, "vercmp_le": c <= 0}[action]
        return 0 if ok else 1

    if action == "variable":
        if names[-1] in ("pkg-config", "pkgconf") and var_name == "pc_path":
            print(":".join(PCDIRS))
            return 0
        pc = find_pc(names[-1])
        if not pc:
            return 1
        variables, _, _, _ = parse_pc(pc)
        if var_name in variables:
            print(expand(variables[var_name], variables))
            return 0
        return 1

    if action == "print-variables":
        pc = find_pc(names[-1])
        if not pc:
            return 1
        variables, _, _, _ = parse_pc(pc)
        for k in variables:
            print(k)
        return 0

    # flags
    seen, libs, cflags = set(), [], []
    for n in names:
        if not collect(n, seen, static, libs, cflags):
            sys.stderr.write(f"Package {n} was not found in the pkg-config search path.\n")
            return 1

    def dedupe(seq):
        out = []
        for s in seq:
            for tok in s.split():
                if tok not in out:
                    out.append(tok)
        return out

    libs_t, cflags_t = dedupe(libs), dedupe(cflags)
    parts = []
    if want_libs or (not want_libs and not want_cflags):
        parts.append(" ".join(libs_t))
    if want_cflags or (not want_libs and not want_cflags):
        parts.append(" ".join(cflags_t))
    print(" ".join(p for p in parts if p))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
