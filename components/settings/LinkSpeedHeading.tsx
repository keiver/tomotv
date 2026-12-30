import { formatMbps, RateHeading } from "@/components/settings/RateHeading";
import { COLORS } from "@/constants/colors";
import { carriedRungs } from "@/services/adaptiveQuality";
import { t } from "@/services/i18n";

/** What a re-measure tap answers with when no figure lands. */
export type LinkRateOutcome = "linkBusy" | "noReading";

/** The outcome a tap shows: a busy link is named without probing, a probe that read nothing says so. */
export function linkRateOutcome(bps: number | null, held: boolean, activeDownloads: number): LinkRateOutcome | null {
  if (held || activeDownloads > 0) return "linkBusy";
  return bps == null ? "noReading" : null;
}

/** The reading is approximate, so a tenth shows only under 10 Mbps, where it still matters. */
function wholeMbps(bps: number): number {
  return bps < 10_000_000 ? bps : Math.round(bps / 1_000_000) * 1_000_000;
}

interface LinkSpeedHeadingProps {
  title?: string;
  /** Measured speed to the connected server, bits/second; null = not measured. */
  measuredBps: number | null;
  /** A probe is running right now, so the figure reads as sampling. */
  measuring: boolean;
  /** The last tap's answer; while set it replaces the figure until the next focus or tap. */
  outcome?: LinkRateOutcome | null;
  /** The device has no network path: an unmeasured link shows no figure. */
  offline?: boolean;
  /** A press on the heading asks for a fresh measurement. */
  onRemeasure?: () => void;
  /** TV focus lets the card below use this heading as its top edge. */
  onFocus?: () => void;
  onBlur?: () => void;
}

/** The streaming heading: measured server speed, a press re-measures it. */
export function LinkSpeedHeading({ title, measuredBps, measuring, outcome, offline = false, onRemeasure, onFocus, onBlur }: LinkSpeedHeadingProps) {
  const measured = measuredBps != null && !measuring;
  // The tap's answer outranks everything but a running check: a press always shows its outcome.
  const answered = !measuring ? outcome : null;
  // Short on purpose: the pending strings share the header line with the title.
  const rate = measuring
    ? t("settings.checking")
    : answered
      ? t(answered === "linkBusy" ? "settings.linkBusy" : "settings.noReading")
      : measuredBps == null
        ? offline
          ? ""
          : t("settings.notMeasured")
        : formatMbps(wholeMbps(measuredBps));
  const spoken = measured ? t("settings.streamingConn").replace("{rate}", rate) : t("settings.streamingRate").replace("{rate}", rate);
  // A landed figure is white like the title, red once the connection carries no preset.
  // A probe that read nothing is red too; a busy link keeps the header ink.
  const rateInk = answered ? (answered === "noReading" ? COLORS.DESTRUCTIVE : undefined) : !measured ? undefined : carriedRungs(measuredBps) === 0 ? COLORS.DESTRUCTIVE : COLORS.TEXT_PRIMARY;

  return (
    <RateHeading
      title={title ?? t("settings.streamingQuality")}
      rate={`${measured && !answered ? "~" : ""}${rate.toUpperCase()}`}
      ink={rateInk}
      spoken={spoken}
      onPress={onRemeasure}
      disabled={measuring}
      hint={t("settings.measureAgain")}
      onFocus={onFocus}
      onBlur={onBlur}
    />
  );
}
