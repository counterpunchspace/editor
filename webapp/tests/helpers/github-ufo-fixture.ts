// Minimal valid UFO 3 source files shared by mocked and live GitHub Playwright tests.

export const MINIMAL_UFO_FILES: Record<string, string> = {
    'metainfo.plist': `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>creator</key>
    <string>space.counterpunch.test</string>
    <key>formatVersion</key>
    <integer>3</integer>
</dict>
</plist>
`,
    'fontinfo.plist': `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>ascender</key>
    <integer>800</integer>
    <key>descender</key>
    <integer>-200</integer>
    <key>familyName</key>
    <string>TestFont</string>
    <key>styleName</key>
    <string>Regular</string>
    <key>unitsPerEm</key>
    <integer>1000</integer>
</dict>
</plist>
`,
    'layercontents.plist': `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict/>
</plist>
`.replace(
        '<dict/>',
        `<array>
    <array>
        <string>public.default</string>
        <string>glyphs</string>
    </array>
</array>`
    ),
    'glyphs/contents.plist': `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>A</key>
    <string>A_.glif</string>
    <key>B</key>
    <string>B_.glif</string>
</dict>
</plist>
`,
    'glyphs/A_.glif': `<?xml version="1.0" encoding="UTF-8"?>
<glyph name="A" format="2">
    <advance width="600"/>
    <unicode hex="0041"/>
    <outline>
        <contour>
            <point x="50" y="0" type="line"/>
            <point x="550" y="0" type="line"/>
            <point x="300" y="700" type="line"/>
        </contour>
    </outline>
</glyph>
`,
    'glyphs/B_.glif': `<?xml version="1.0" encoding="UTF-8"?>
<glyph name="B" format="2">
    <advance width="550"/>
    <unicode hex="0042"/>
    <outline>
        <contour>
            <point x="50" y="0" type="line"/>
            <point x="500" y="0" type="line"/>
            <point x="500" y="700" type="line"/>
            <point x="50" y="700" type="line"/>
        </contour>
    </outline>
</glyph>
`
};
