# 02 · Geometry, type, color and movement

[Behavior](03-daily-use.md) · [Collaboration](04-review.md)

## Calibrate against the window

Use the source’s **1632 × 1020 window** for the reference render. All coordinates below are in the original 1920 × 1200 picture with origin top left. Subtract (144,90) for window coordinates. Treat one source pixel as one design unit for the comparison fixture, then scale with platform type and display settings. The capture does not identify CSS pixels or screen scale. Geometry is estimated to about 1–3 px at hard edges. Type sizes, radii, opacity curves, shadows and all breakpoints below are implementation targets unless explicitly measured.

Leave window chrome and desktop wallpaper to the OS. Use actual account identity inside Hudson. No fake window controls, fake cursors, looping playback or wallpaper inside the client.

## The list is a table with the visual weight of a page

Use 0030 at 100%. The frame has one warm base, one inset paper surface, and one list. No nested tiles around individual requests.

| Element | Reference bounding edges or centers | Build rule |
|---|---|---|
| Shell | x144–1776, y90–1110, corners about 14 | Let the system clip the outer window. Keep top chrome out of draggable hit targets. |
| Rail | 279 to paper edge, interior x160–398 | Use the 274 px rail track and a 5 px gap to the paper. Reserve 16 left and 25 right to the paper at reference size. Brand centered y151, compose x348 and toggle x382. Search y181–215. |
| Navigation | selected row y229–262, next center 282 | 34 high, 2–3 gap. Selection white, thin keyline, shallow shadow, 8 radius. Icons near x177, text x195, count ends x390. |
| Groups | Projects y334, Recent y454, items on ~36 pitch | Modest gray headings with downward caret, no uppercase. First project y368. Recent y488, 524, 561, 597, 633. Truncate text only. |
| Footer | Feedback y1032, Settings y1068 | Pin below a scrollable rail. Account is persistent and inspectable even when compact. |
| Paper | x423–1751, y115–1085 | 25 top, bottom and right. 11 radius, 1 px cool-gray edge, low shadow. |
| Header | y115–187 | Back/forward centers x488/520 and title x548. Detail adds menu at x460 and a divider y186. List actions end x1719. |
| Tabs | centers y213, underline y236, rule x445–1715 | First label starts x474. ~32 between tab groups. Active ink and thin underline, no filled segment. |
| Rows | x445–1715, top ~253, centers 278 + 50n | 50 pitch. First 10 finish near y753. Preserve the whitespace beneath. One subtle divider between rows. |
| Leading | dot x463, avatar x473–498, source x513–726 | 5–6 dot, 25 image with 7 radius. Human photo or recognizable source. Channel badge about 12 at bottom right. |
| Middle | subject x740, preview after ≈11 gap, end x1355 | Subject keeps intrinsic width up to its cap. The preview gets remaining width and a single ellipsis. No fixed start for preview. |
| Trailing | status x1368, glyph x1585–1606, age right x1715 | Reserve columns even when status is empty. Four ascending rounded bars, ~3.5 wide, 2 gap, heights 4/7/10/14. Distinguish filled and unfilled. |

Reproduce the x coordinates with a 1270-wide row grid, tracks 28 / 40 / 227 / flexible 628 / 217 / 32 / 98. These tracks include the following gutter. On touch, widen the source mark’s track from 40 to 44 and any interactive 32 px track to 44. Take the difference from the flexible middle. Keep targets disjoint, including the row link. Text aligns on the baseline, avatars on the center. Use tabular numbers only for counts, ages and aligned measures. Let long names use ellipsis with focus and hover disclosure. When the subject is itself a question it may use the full middle. Keep the action and its scope together. Never truncate a destructive target into apparent safety.

## From a strategic development to the work

Use the existing material update line for the leading insight. A brief with no action can say **Beyond · The square is easier to find. The healer’s house still looks like its neighbors.** Expanding the brief reveals the dated comparison, named idea, changed constraint and a view from the approach. Keep the evidence next to the claim. Do not add a second counter, dashboard tiles or an empty questionnaire. Make the current scope and interval reachable by keyboard.

In [the studio session](17-leading.md#walk-me-through-the-cottage), give the scene most of the window. Keep the contributor and the selected evidence visible beside the conversation. Pin the earlier view, match the camera, annotate a copy and return to the live result without losing the discussion. Label a generated study directly on its frame. On a narrow screen, alternate between the scene and the conversation at the same named anchor. Provide a text list of marks with author, version, location and description. Keep a direct route to the brief at every depth. Restore focus without animating through each intermediate level. This is a Hudson-native interactive studio flow.

## A single question

See 0163, 0430, 0648 and 1840. The reading column begins x558, ends ~1500, width ~942. Its center x1029 is **58 px left of the paper center**. At reference size use a 135 px left inset and leave ~251 on the right. Anchor the resting dock to this reading axis. Do not center the card again inside its remaining whitespace.

- Title ink begins around y225. Metadata starts y262, height 31, 6–8 gap. Use small bar, folder and person icons before the labels. A clock pill is inserted first while running. Summary aligns to the right edge.
- Card starts y311, radius 16, 1 px border, no elevation. Author icon at x581, name at x610, time in muted text on the same line. Main text begins x581. Author center y344, question ink y375–390, first explanation y412–427. Typical next paragraph y451 with 28 line pitch. Padding 22–24.
- Heights change with evidence. Approximate lower edges are y831 (test), 567 (text), 765 (prototype), 763 (comments), 736 (ship). Never reserve an empty image rectangle. Maximize readability before filling width.
- Test panel x581–1478, y519–806. Neutral rounded well, 16 inset, blue tile about 284 × 253, right panel about 564 × 253. Dot-matrix count, small white status chip, named check rows at ~52 pitch. A recent sample must be identified as such. Provide a keyboard path to all tests and the exact run.
- Prototype sits inline at x581, ~268 × 223. Header ~40 with window pictogram, name and two 26 px icon buttons, ~153 high poster, footer ~30. Preserve aspect ratio. A version change invalidates the poster. The return card uses a full-width attachment with the same header, three ~76 px rows, small round photos, gray attribution, dark comment on the next line.
- Compact dock outer y966–1017, bottom clearance ~68 from paper. White capsule, 4–5 inset, raised inner primary with 40 height and a circular return cue. The bubble sits outside the primary. Expanded tools add about 86 px on the right. Keep the primary’s left edge fixed as tools appear. The outer midpoint may drift. For Merge it, the compact bounds are about x937–1120, expanded x937–1209. Reserve clearance for the whole expanded state. Progress uses a smaller centered Reply… R capsule. Content may scroll behind a very short fade but its final line must clear the dock by 24.

## Review surfaces

Side keeps the rail. The thread starts x473, width ~503. Header baselines align with the right pane. Earlier messages is a small independent disclosure. The reply composer spans the column bottom with a small R box. Preview frame x1021–1737, y200–1071. Its top tools occupy two rows separated by hairlines, then a scaled stage, large white breathing room and bottom mode switch. Keep the reading and preview scroll owners independent.

Full occupies the window. Left return/title pill x253–439, y103–143. Three device outlines near x785–882, selected desktop on a small gray disk. Refresh and Home disclosure to the right. Share, Comments, Side view and a circular close end at x1755. Tool heights 36–40. Inner stage x163–1757, y168–1092 with 15 radius. Horizontally center the 42-high floating Interact / Comment switch near y1057 against **the stage**. Use a pointer and a speech outline, active segment lightly filled.

Share x985–1420, y150–467. Align its right edge near the Share trigger, clamp inside the window. Radius 16, 1 border, broad shallow shadow. Title at x1004 y177. Three 42-high rows with 26 px photos, name x1042, selection center x1390. Note x1002–1403 y335–401. Footer right edge x1403, y414–451. A near-black send pill is the only heavy action here. No dimming over the rest of this preview.

Comment mode stage x163–1355, gutter ~19, panel x1374–1757 y167–1091. 20 inset. Header y194. Cards start ~236, 335 and 434. Each has a top identity/time row with two small actions, comment text below, and 12 gap to next. Bottom divider ~889, composer ~902–1008, send row ~1028–1072. Between 1558 and 1605 the first staged comment introduces the Send strip and raises the composer about 63 px. In Hudson reserve the strip on entering Comment mode. Preserve input position as comments arrive. In Hudson reserve a quiet audience line before typing. Render [live drafts](04-review.md#live-writing-in-a-shared-review) in the existing comment row with the author’s caret and a muted Writing label. Update text in place without animating each letter or pulsing the whole card. The stage re-fits for the reduced width. Marker diameter ~36 with white rim, shadow and small lower corner. Use an accent rim for the local draft. Never derive the hit point from the marker center after collision avoidance.

## Inside the prototype

Original and revision are **content**, a demanding example of an artifact to be inspected. Use this as a parity fixture. Never turn Hudson’s entry screen into a migration dashboard.

- The gray canvas contains a left Move / Teams selector, All folders selected with a raised white fill, then Design, Finance, Marketing and Sales with small line icons. Left navigation at x301–542. Main area x568–1616.
- Dotted large metrics 48k Files with a citron badge, 41k Moved, 12 Need you. Below is a pale round-ended strip from Mon to Thu with colored points, vertical ticks and a centered Move on track pill with a smaller rate line. Preserve the small labels at native size.
- Three large cards at y382–674, ~335 wide with ~21 gaps. Moved has warm cream into luminous green, white dotted 86%, On track and a dotted histogram. Time left has a cool upper edge, radial orange center, white dotted 2.5, “days, done before Thursday” and baseline ticks. Links being rewritten has an embossed disk and blue folder, 7–10 min and a small Dropbox explanation. Soft tinted shadows sit below the colored cards.
- Teams and See all precede three shorter cards y751–906. Design 12.4k files, 96%, vertical ticks and a black marker. Finance 8.1k, 88%, curved line and triangular marker. Marketing 9.6k, 71%, dotted bars with dark tail. The revision keeps positions and values, replaces the duration with THU and Done Thursday at 4pm, adds a citron Next by Finance and a peach Behind by Marketing. Those three local changes are the proof to inspect. All other data should stay put. The smaller inline poster has additional title content. Never assume pixel-identical layouts between responsive variants.

## Visual tokens

These are 7 × 7 RGB medians on flat areas of decoded frames, with coordinates for rechecking. Gradients are sample points. Content colors stay within their artifact.

| Role | Measured samples | Hudson target |
|---|---|---|
| Base and paper | 0030 (350,690) #FAFAF8, (455,770) #FEFEFE | #FAFAF8 and #FFFFFF |
| Dark button | 0930 (1172,428) #15171B | #17181C, white type |
| Alex label | 0030 (1234,805) #4C6080 | #4C6080 with white text |
| Test gradient | 0235 (708,570) #C9E0FB, (700,645) #90BCFF, (720,758) #4477F4 | Reproduce in fixture. Back white labels with #17181C where the gradient fails contrast. |
| Stage and comment wash | 0930 (1583,970) #E8E7EA, 1645 (1289,987) #DEE2E8 | Stage #E9E8EB. Cool overlay in annotation mode only. |
| Prototype | 0930 (742,425) #F5D6B7, (710,654) #26A542, (1145,570) #FF7E24, (1500,637) #F1F1F3 | Warm gradients and folder surround belong to the preview. |
| End title | 2780 (500,160) #FFFFFF, (500,921) #FFF9F2, (500,1062) #FCF7F0 | Optional warm background for the [caught-up illustration](14-return.md#the-last-item). |

Implementation palette for remaining details (estimates, not sampled constants) — text #191A1D, secondary #62636A, quiet #696A72, keyline #E5E5E7, row hairline #F3F3F4, hover #F6F6F6, focus #2458C6. Warm unread dot #C5500B. Meher #AC502A, Paloma #79479F, Ruben #23734F. Use name and shape as well as hue. Dark appearance is a Hudson extension. Start with #18191C, #202125, #F6F6F7, #B7B9C0 and #44464D for base, paper, ink, secondary and border. Preserve artifact colors. Use #96BAFF for focus on dark paper. The light theme’s blue would give only 2.52∶1 there. Reserve hairlines for decoration. Where the outline alone identifies a control use #727480 on light paper or #797D89 on dark. On variable backgrounds use a solid backing or a two-tone ring. Verify normal text at 4.5∶1, large text, meaningful boundaries and focus indicators at 3∶1 against their actual surroundings. Use system colors in forced colors mode.

Use the system neo-grotesque stack with optical sizing. Reference family unknown. Start with title 27/34 medium 550 and −0.6 px tracking, header 19/26 medium, label and row 16/22 regular or 550, metadata 14/20, age 14/20, pill 13/18 medium, card copy 17/28 regular, question same size 600, action 15/20 medium. Use crisp 16–18 line icons, 1.5 stroke, round caps. Define shadow levels as sheet 0 2 6 at 4% black, button 0 1 3 at 6%, dock 0 4 14 at 8% plus 0 14 36 at 4%, popover 0 12 36 at 12%. Keep depth off ordinary text cards.

## Motion score

The source is 60 fps. These are visual intervals, including editorial decisions. Proposed curves are approximations. Prefer transform and opacity on small isolated layers. Final layout and focus must be correct with animations entirely disabled.

| Evidence | How to reproduce | Interruption rule |
|---|---|---|
| 138–159, 372–393, 594 onward, 1803 onward, 2247 onward | Header and rail change immediately. Start body about 54 px right and transparent. Translate to zero and fade to full in ~330 ms, ease-out cubic (0.22,0.75,0.28,1). Dock fades at final y. | Supersede on new navigation. No stacked pages or blank network wait. Reverse suggestion for Back is unobserved. |
| 295–305 and 1958–1966 | Expand trailing tool space over ~160 ms, opacity 0→1, translate 4 px toward rest. Keep primary stationary. | Enter on pointer approach within 12 px or focus within. Exit after 160 ms grace outside the union. Stay open across popups. |
| 726–746 | Crossfade preview and sheet together ~320 ms. No long zoom or separate share click. | Escape first dismisses sheet. Repeated activation does not open another one. |
| 1072–1086 and 1702–1716 | Incoming content fades into a reserved 50 px slot over ~230 ms. No broad flash. | A real arrival must respect frozen order and selection. Only reserve when an arrival is known. |
| 1302–1318 and 1338–1353 | Pin and count update first. Card fades in over ~250 ms. Own draft and staged state appear directly at 1425 and 1605. | Coalesce counts. Never animate the write target out from under a pointer. |
| 1146, 1233, 1683, 2343, 2547 | Single-frame changes. Use direct replacement when the full image is ready. Different people are separate review sessions. | Never switch accounts during a review. Preserve stage scale choice on return. |
| 2043, 2058, 2085, 2106, 2133, 2154, 2177, 2205 | Discrete progress lines and a cycling 3 × 3 dot motif. 2178–2205 shows ~450 ms of eased following. | Only follow while pinned to tail. Pause on manual scroll, focus, selection or hidden window. No artificial typing. |
| 2677 onward, 2705–2739, ~2860–2912 | Card dissolves and settles into the empty state. | In product never fade the window to black. |

Measured first dark title pixel on the first entry at frames 139, 141, 144, 147, 150, 153, 156 and 159 was x605, 592, 578, 568, 563, 560, 558 and 558. Minimum red channel in that title band moved from 213 toward ~12. Thresholding couples opacity with position. This is a useful displacement envelope, not a recovered easing function.

Pointer arrows are colored with white outlines and shadows. Each rounded name sits down and right, about 29 high with 16 white semibold type. Press cues shrink and rebound over roughly ten frames. Show remote pointers only where presence is permitted. Keep the local OS pointer, omit the local name outside demonstration mode, flip remote tags away from edges and move them off the current reading target. Do not intercept pointer events. No sound effects by default.
