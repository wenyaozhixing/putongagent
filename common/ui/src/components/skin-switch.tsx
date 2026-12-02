import { useEffect, useRef, useState } from "react";
import { Check, Palette } from "lucide-react";
import { api } from "../api";
import { applySkin, cacheSkin, SKINS, type Skin } from "../skin";
import { useT } from "../i18n/locale";

/**
 * 换皮肤 = 顶栏上一个**下拉**，不在平台设置页里。
 *
 * 为什么从设置页搬出来：皮肤是"看一眼就想换"的东西，藏在「全部 → 设置」里要先记住路径、
 * 再滚过去；放进顶栏后在任何一层都能点。它仍然是全平台生效的偏好（真相在服务端
 * `runtime/appearance.json`），只是换了个触手可及的位置。
 *
 * 为什么是自绘下拉而不是原生 `<select>`：原生那枚控件没法把八套皮肤**长什么样**画出来，
 * 用户只能靠名字猜；而且它的高度、圆角、箭头在三个平台上各长一样、
 * 都跟顶栏对不上。这里一个按钮（当前配色预览 + 名字 + 箭头）+ 一张八行的菜单（每行带
 * 配色预览、名字和一句话说明），一眼就能挑。预览色刻意写死字面色（`skin-swatch-*`），
 * 不引用令牌，否则预览会跟着当前皮肤一起变色。
 *
 * 触发键是**一枚调色板图标**（无名字、无底、无框），跟它左边的齿轮凑成一对图标——见
 * `components/tabbar.tsx` 里那段注释。当前是哪套由菜单里的选中项与钩子说明，不再由按钮自己画
 * （按钮只有 30px，塞三枚色块进去就跟旁边的齿轮不是一路分量了）。
 */
export function SkinSwitch() {
  const t = useT();
  const [current, setCurrent] = useState<Skin | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void api.appearance.get().then((next) => setCurrent(next.skin)).catch(() => {
      /* 读不到就当没选中：菜单里所有选项仍然可选，选了会走一次保存。 */
    });
  }, []);

  // 点外面 / 按 Esc 收起。菜单是自绘的，浏览器不会替我们做这件事。
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const active = SKINS.find((skin) => skin.id === current) ?? null;

  const pick = async (skin: Skin): Promise<void> => {
    setOpen(false);
    if (skin === current) return; // 选的就是当前那套：不白跑一次保存
    setBusy(true); setError(null);
    try {
      const saved = await api.appearance.save(skin);
      setCurrent(saved.skin); applySkin(saved.skin); cacheSkin(saved.skin);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="skin-switch" ref={box}>
      <button
        type="button"
        className="skin-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={t("skinSwitch.label", { current: active ? t(active.nameKey) : t("skinSwitch.loading") })}
        disabled={busy}
        title={error ? t("skinSwitch.failed", { error }) : t("skinSwitch.title", { current: active ? t(active.nameKey) : t("skinSwitch.loading") })}
        onClick={() => setOpen((value) => !value)}
      >
        <Palette size={16} aria-hidden="true" />
      </button>
      {open && (
        <div className="skin-menu" role="listbox" aria-label={t("skinSwitch.menu")}>
          <div className="skin-menu-title">{t("skinSwitch.menuTitle")}<span>{t("skinSwitch.menuNote")}</span></div>
          {SKINS.map((skin) => (
            <button
              type="button"
              key={skin.id}
              role="option"
              aria-selected={skin.id === current}
              className={`skin-option${skin.id === current ? " is-active" : ""}`}
              onClick={() => void pick(skin.id)}
            >
              <Swatch skin={skin.id} />
              <span className="skin-option-text">
                <strong>{t(skin.nameKey)}</strong>
                <small>{t(skin.descKey)}</small>
              </span>
              {skin.id === current && <Check size={14} className="skin-check" aria-hidden="true" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** 三枚小色块 = 这套皮肤的背景 / 卡片 / 强调色。 */
function Swatch({ skin }: { skin: Skin | null }): React.ReactElement {
  return (
    <span className={`skin-swatch skin-swatch-${skin ?? "warm"}`} aria-hidden="true"><i /><i /><i /></span>
  );
}
