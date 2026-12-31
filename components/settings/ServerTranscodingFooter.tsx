/** The Server transcoding card's foot: what the server itself allows this account, in one sentence with its state inked. */
import { SectionFooter } from "@/components/settings/SectionFooter";
import { StateSentence } from "@/components/settings/StateSentence";
import { serverTranscodingFooter } from "@/components/settings/transcodingCopy";
import type { TranscodePermissions } from "@/services/jellyfin/transcodePermissions";

export function ServerTranscodingFooter({ permissions }: { permissions: TranscodePermissions | null }) {
  const sentence = serverTranscodingFooter(permissions);
  if (!sentence) return null;
  return (
    <SectionFooter>
      <StateSentence sentence={sentence} />
    </SectionFooter>
  );
}
