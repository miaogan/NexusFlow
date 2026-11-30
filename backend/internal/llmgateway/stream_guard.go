package llmgateway

// streamGuard buffers a streamed completion so a blocked phrase never reaches
// the client. It keeps the last `holdback` runes in the window and rescans an
// overlap so patterns split across chunks are still detected.
type streamGuard struct {
	check      func(string) bool
	holdback   int
	maxSegment int
	pending    []rune
	overlap    []rune
}

func newStreamGuard(check func(string) bool, holdback, maxSegment int) *streamGuard {
	if holdback <= 0 {
		holdback = 64
	}
	if maxSegment <= 0 {
		maxSegment = 512
	}
	return &streamGuard{check: check, holdback: holdback, maxSegment: maxSegment}
}

// Feed appends a delta and returns the safe prefix to emit. blocked is true
// when the scanner rejects the segment.
func (s *streamGuard) Feed(piece string) (string, bool) {
	if piece == "" {
		return "", false
	}
	s.pending = append(s.pending, []rune(piece)...)
	if len(s.pending) <= s.holdback {
		return "", false
	}
	cut := len(s.pending) - s.holdback
	if cut > s.maxSegment {
		cut = s.maxSegment
	}
	cut = sentenceBoundary(s.pending, cut)
	if cut <= 0 {
		return "", false
	}
	segment := s.pending[:cut]
	window := string(append(append([]rune{}, s.overlap...), segment...))
	if s.check(window) {
		return "", true
	}
	s.pending = append([]rune{}, s.pending[cut:]...)
	s.overlap = tailRunes(window, s.holdback)
	return string(segment), false
}

// Flush scans the remaining window at end of stream.
func (s *streamGuard) Flush() (string, bool) {
	if len(s.pending) == 0 {
		return "", false
	}
	window := string(append(append([]rune{}, s.overlap...), s.pending...))
	if s.check(window) {
		return "", true
	}
	out := string(s.pending)
	s.pending = nil
	return out, false
}

func sentenceBoundary(runes []rune, limit int) int {
	if limit > len(runes) {
		limit = len(runes)
	}
	for i := limit - 1; i > 0; i-- {
		switch runes[i] {
		case '。', '！', '？', '.', '!', '?', '\n':
			return i + 1
		}
	}
	return limit
}

func tailRunes(text string, n int) []rune {
	runes := []rune(text)
	if n >= len(runes) {
		return runes
	}
	return append([]rune{}, runes[len(runes)-n:]...)
}
