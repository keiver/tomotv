import { readServerToneMapping } from "@/services/jellyfin/toneMapping";
import { useEffect, useState } from "react";

/** Whether the server tone maps HDR; null until read and when it cannot be known. */
export function useServerToneMapping(): boolean | null {
  const [toneMapping, setToneMapping] = useState<boolean | null>(null);
  useEffect(() => {
    let mounted = true;
    void readServerToneMapping().then((answer) => {
      if (mounted) setToneMapping(answer);
    });
    return () => {
      mounted = false;
    };
  }, []);
  return toneMapping;
}
