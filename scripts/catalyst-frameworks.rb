# Repairs the embedded Catalyst copy before CocoaPods strips architectures and signs it.
module TomoCatalystFrameworks
  MARKER = '# TomoTV: repair Catalyst framework layout'.freeze
  HOOK = <<~'SH'.freeze
    # TomoTV: repair Catalyst framework layout
    if [[ "${EFFECTIVE_PLATFORM_NAME:-}" == "-maccatalyst" ]]; then
      case "$(basename "$1")" in
        React.framework|ReactNativeDependencies.framework)
          /usr/bin/python3 "${PODS_ROOT}/../../scripts/fix-catalyst-framework.py" "${destination}/$(basename "$1")"
          ;;
      esac
    fi

  SH

  def self.patch_embed_script(path)
    return unless File.file?(path)

    contents = File.read(path)
    return if contents.include?(MARKER)

    anchor = '  basename="$(basename -s .framework "$1")"'
    unless contents.scan(anchor).size == 1
      raise 'Catalyst: cannot locate the framework embedding hook in the CocoaPods script.'
    end
    File.write(path, contents.sub(anchor, HOOK.lines.map { |line| line.strip.empty? ? "\n" : "  #{line}" }.join + anchor))
  end
end
