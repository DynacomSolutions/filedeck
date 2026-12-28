import { useSyncExternalStore } from "react";
import { THEME_COLOR, WHITE } from "./designTokens";
import { cssColourToHex, DEFAULT_PRESENTATION, minimumParagraphSpace, setPresentation, usePresentation, type ReadingFont } from "./presentation";
import "./presentation.css";
import { Dropdown } from "./Dropdown";
import { useI18n, type MessageKey } from "./i18n";

const FONTS: { value: ReadingFont; labelKey: MessageKey }[] = [
  { value: "system", labelKey: "pres.fontSystem" },
  { value: "serif", labelKey: "pres.fontSerif" },
  { value: "mono", labelKey: "pres.fontMono" },
];

function subscribeTheme(update: () => void) {
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}

const currentTheme = () => document.documentElement.dataset.theme;
const serverTheme = () => undefined;

export function PresentationSettings() {
  const { t } = useI18n();
  const s = usePresentation();
  const themeName = useSyncExternalStore(subscribeTheme, currentTheme, serverTheme);
  const theme = themeName ? getComputedStyle(document.documentElement) : undefined;
  const themeText = cssColourToHex(theme?.getPropertyValue("--fg") ?? "", WHITE);
  const themePage = cssColourToHex(theme?.getPropertyValue("--bg") ?? "", THEME_COLOR.dark);
  return (
    <section className="set-sec presentation-sec" aria-labelledby="set-presentation">
      <h2 id="set-presentation">{t("pres.heading")}</h2>
      <p className="muted">{t("pres.intro")}</p>
      <div className="presentation-grid">
        <div className="presentation-field"><label htmlFor="presentation-foreground">{t("pres.textColour")}</label><input id="presentation-foreground" aria-label={t("pres.textColour")} type="color" value={s.foreground || themeText} onChange={(e) => setPresentation({ foreground: e.target.value })} />
          <button type="button" onClick={() => setPresentation({ foreground: "" })}>{t("pres.useThemeText")}</button>
        </div>
        <div className="presentation-field"><label htmlFor="presentation-background">{t("pres.pageColour")}</label><input id="presentation-background" aria-label={t("pres.pageColour")} type="color" value={s.background || themePage} onChange={(e) => setPresentation({ background: e.target.value })} />
          <button type="button" onClick={() => setPresentation({ background: "" })}>{t("pres.useThemePage")}</button>
        </div>
        <div className="presentation-field"><label htmlFor="presentation-font">{t("pres.font")}</label><Dropdown id="presentation-font" label={t("pres.readingFont")} value={s.font} onChange={(v) => setPresentation({ font: v as ReadingFont })} options={FONTS.map((f) => ({ value: f.value, label: t(f.labelKey) }))} /></div>
        <div className="presentation-field"><label htmlFor="presentation-size">{t("pres.textSize")}</label><output htmlFor="presentation-size">{s.fontSize}px</output><input id="presentation-size" aria-label={t("pres.textSize")} type="range" min="14" max="32" step="1" value={s.fontSize} onChange={(e) => setPresentation({ fontSize: Number(e.target.value) })} /></div>
        <div className="presentation-field"><label htmlFor="presentation-line-height">{t("pres.lineSpacing")}</label><output htmlFor="presentation-line-height">{s.lineHeight.toFixed(1)}×</output><input id="presentation-line-height" aria-label={t("pres.lineSpacing")} type="range" min="1.5" max="2" step="0.1" value={s.lineHeight} onChange={(e) => setPresentation({ lineHeight: Number(e.target.value) })} /></div>
        <div className="presentation-field"><label htmlFor="presentation-paragraph-space">{t("pres.paragraphSpacing")}</label><output htmlFor="presentation-paragraph-space">{s.paragraphSpace.toFixed(1)}em</output><input id="presentation-paragraph-space" aria-label={t("pres.paragraphSpacing")} type="range" min={minimumParagraphSpace(s.lineHeight)} max="3" step="0.1" value={s.paragraphSpace} onChange={(e) => setPresentation({ paragraphSpace: Number(e.target.value) })} /></div>
        <div className="presentation-field"><label htmlFor="presentation-line-measure">{t("pres.lineWidth")}</label><output htmlFor="presentation-line-measure">{t("pres.characters", { count: s.lineMeasure })}</output><input id="presentation-line-measure" aria-label={t("pres.lineWidth")} type="range" min="45" max="100" step="5" value={s.lineMeasure} onChange={(e) => setPresentation({ lineMeasure: Number(e.target.value) })} /></div>
      </div>
      <button type="button" className="presentation-reset" onClick={() => setPresentation(DEFAULT_PRESENTATION)}>{t("pres.reset")}</button>
    </section>
  );
}
