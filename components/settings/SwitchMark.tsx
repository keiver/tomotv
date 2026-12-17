import { COLORS } from "@/constants/colors";
import { useCardPalette } from "@/hooks/useCardPalette";
import { Ionicons } from "@expo/vector-icons";
import { Platform, Switch } from "react-native";

const IS_TV = Platform.isTV;

interface SwitchMarkProps {
  /** The TV circle's size. The system switch has its own. */
  size: number;
  on: boolean;
  onToggle?: () => void;
  disabled: boolean;
  /** The row wears the accent fill, where a mark in the accent would vanish. */
  onGold: boolean;
}

/** An on/off row's trailing mark in the theme's accent: the system switch, or on TV a circle, filled with a check when on. */
export function SwitchMark({ size, on, onToggle, disabled, onGold }: SwitchMarkProps) {
  const palette = useCardPalette();
  if (IS_TV) {
    return <Ionicons name={on ? "checkmark-circle" : "ellipse-outline"} size={size} color={onGold ? palette.ink : on ? palette.accent : COLORS.TEXT_TERTIARY} />;
  }
  return <Switch value={on} onValueChange={onToggle} disabled={disabled} trackColor={{ true: palette.accent }} />;
}
