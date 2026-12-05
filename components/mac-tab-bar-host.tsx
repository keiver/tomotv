import { APP_PLATFORM } from "@/utils/hostEnvironment";
import type { PropsWithChildren } from "react";
import { requireNativeComponent, StyleSheet, type ViewProps } from "react-native";

const Host = APP_PLATFORM === "Mac Catalyst" ? requireNativeComponent<ViewProps>("MacTabBar") : null;

export function MacTabBarHost({ children }: PropsWithChildren) {
  return Host ? <Host style={styles.host}>{children}</Host> : children;
}

const styles = StyleSheet.create({ host: { flex: 1 } });
