/** The language list names the device's language once, on the System row, unless it was picked by name. */
import { languageRows } from "@/app/language";

describe("languageRows", () => {
  it("hides the device language row", () => {
    expect(languageRows("de", null)).toEqual(["en", "fr", "es", "ru"]);
    expect(languageRows("de", "fr")).toEqual(["en", "fr", "es", "ru"]);
  });

  it("keeps it when it is the stored choice", () => {
    expect(languageRows("de", "de")).toEqual(["en", "de", "fr", "es", "ru"]);
  });
});
