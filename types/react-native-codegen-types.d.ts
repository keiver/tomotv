// React Native ships no types for this path; the type files of react-native-video and react-native-safe-area-context import it.
declare module "react-native/Libraries/Types/CodegenTypes" {
  import type { CodegenTypes } from "react-native";
  export = CodegenTypes;
}
