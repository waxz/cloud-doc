import type { BlockNoteEditor } from '@blocknote/core';
import { SuggestionMenuController } from '@blocknote/react';
import { ActionIcon, Button, Group, Popover, SimpleGrid, Stack, Text, TextInput, Tooltip, UnstyledButton } from '@mantine/core';
import { IconMoodSmile, IconSearch } from '@tabler/icons-react';
import { useMemo, useState } from 'react';

export interface EmojiEntry {
  e: string;
  k: string;
  cat: 'faces' | 'gestures' | 'docs' | 'dev' | 'ideas' | 'places' | 'fun';
}

export const EMOJI_CATEGORIES: { id: 'all' | EmojiEntry['cat']; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'docs', label: 'Docs' },
  { id: 'ideas', label: 'Status' },
  { id: 'dev', label: 'Tech' },
  { id: 'faces', label: 'Faces' },
  { id: 'gestures', label: 'People' },
  { id: 'places', label: 'World' },
  { id: 'fun', label: 'Fun' },
];

export const EMOJI_LIST: EmojiEntry[] = [
  // Docs & Organization
  { e: '📄', k: 'page document file note', cat: 'docs' },
  { e: '📝', k: 'memo write note draft edit', cat: 'docs' },
  { e: '📌', k: 'pin tack important', cat: 'docs' },
  { e: '📍', k: 'round pushpin location', cat: 'docs' },
  { e: '📎', k: 'paperclip attach file', cat: 'docs' },
  { e: '📚', k: 'books library wiki docs', cat: 'docs' },
  { e: '📖', k: 'open book read guide manual', cat: 'docs' },
  { e: '📓', k: 'notebook journal', cat: 'docs' },
  { e: '📒', k: 'ledger notebook', cat: 'docs' },
  { e: '🗂️', k: 'card index dividers tabs', cat: 'docs' },
  { e: '📁', k: 'folder directory', cat: 'docs' },
  { e: '📂', k: 'open folder', cat: 'docs' },
  { e: '🗃️', k: 'card file box archive', cat: 'docs' },
  { e: '🗄️', k: 'file cabinet archive', cat: 'docs' },
  { e: '📊', k: 'bar chart analytics metrics', cat: 'docs' },
  { e: '📈', k: 'chart increasing growth', cat: 'docs' },
  { e: '📉', k: 'chart decreasing', cat: 'docs' },
  { e: '🧾', k: 'receipt invoice billing', cat: 'docs' },
  { e: '📋', k: 'clipboard checklist spec', cat: 'docs' },
  { e: '🔖', k: 'bookmark tag label', cat: 'docs' },
  { e: '🏷️', k: 'label tag badge', cat: 'docs' },
  { e: '📅', k: 'calendar schedule date', cat: 'docs' },
  { e: '🗓️', k: 'spiral calendar plan', cat: 'docs' },
  { e: '⏰', k: 'alarm clock time deadline', cat: 'docs' },
  { e: '⏳', k: 'hourglass pending wait', cat: 'docs' },
  { e: '🔍', k: 'magnifying glass search find', cat: 'docs' },
  { e: '🗞️', k: 'newspaper news changelog', cat: 'docs' },
  { e: '✉️', k: 'envelope mail inbox message', cat: 'docs' },
  { e: '📬', k: 'mailbox inbox', cat: 'docs' },
  { e: '📦', k: 'package release shipping', cat: 'docs' },

  // Status & Ideas
  { e: '✅', k: 'check mark done complete yes', cat: 'ideas' },
  { e: '☑️', k: 'check box ballot', cat: 'ideas' },
  { e: '❌', k: 'cross mark wrong error no cancel', cat: 'ideas' },
  { e: '⚠️', k: 'warning alert caution', cat: 'ideas' },
  { e: '🚨', k: 'siren alert incident urgent', cat: 'ideas' },
  { e: '🛑', k: 'stop blocked sign', cat: 'ideas' },
  { e: '🚧', k: 'construction wip work in progress', cat: 'ideas' },
  { e: '⭐', k: 'star favorite highlight', cat: 'ideas' },
  { e: '🌟', k: 'glowing star sparkle', cat: 'ideas' },
  { e: '✨', k: 'sparkles magic polish new', cat: 'ideas' },
  { e: '🔥', k: 'fire hot trending', cat: 'ideas' },
  { e: '💡', k: 'light bulb idea tip insight', cat: 'ideas' },
  { e: '🎯', k: 'bullseye target goal okr', cat: 'ideas' },
  { e: '🚀', k: 'rocket launch deploy ship', cat: 'ideas' },
  { e: '⚡', k: 'zap lightning fast performance', cat: 'ideas' },
  { e: '💎', k: 'gem diamond quality', cat: 'ideas' },
  { e: '🏆', k: 'trophy win award', cat: 'ideas' },
  { e: '🚩', k: 'flag milestone issue', cat: 'ideas' },
  { e: '📣', k: 'megaphone announcement', cat: 'ideas' },
  { e: '🔔', k: 'bell notification reminder', cat: 'ideas' },
  { e: '💬', k: 'speech balloon comment chat', cat: 'ideas' },
  { e: '💭', k: 'thought balloon thinking', cat: 'ideas' },
  { e: '❓', k: 'question help faq', cat: 'ideas' },
  { e: '❗', k: 'exclamation important', cat: 'ideas' },
  { e: '♻️', k: 'recycle refactor reuse', cat: 'ideas' },
  { e: '➕', k: 'plus add', cat: 'ideas' },
  { e: '🔴', k: 'red circle status', cat: 'ideas' },
  { e: '🟡', k: 'yellow circle status', cat: 'ideas' },
  { e: '🟢', k: 'green circle status ok', cat: 'ideas' },
  { e: '🔵', k: 'blue circle info', cat: 'ideas' },

  // Tech & Dev
  { e: '⚙️', k: 'gear settings config', cat: 'dev' },
  { e: '🛠️', k: 'hammer wrench tools build', cat: 'dev' },
  { e: '🔧', k: 'wrench fix settings', cat: 'dev' },
  { e: '🔨', k: 'hammer build', cat: 'dev' },
  { e: '🧪', k: 'test tube experiment qa', cat: 'dev' },
  { e: '🧬', k: 'dna architecture schema', cat: 'dev' },
  { e: '🔬', k: 'microscope inspect debug', cat: 'dev' },
  { e: '🐛', k: 'bug issue defect', cat: 'dev' },
  { e: '🔒', k: 'locked security private auth', cat: 'dev' },
  { e: '🔓', k: 'unlocked open', cat: 'dev' },
  { e: '🔑', k: 'key token secret access', cat: 'dev' },
  { e: '🛡️', k: 'shield protect security', cat: 'dev' },
  { e: '💻', k: 'laptop computer code dev', cat: 'dev' },
  { e: '🖥️', k: 'desktop monitor screen', cat: 'dev' },
  { e: '📱', k: 'mobile phone iphone', cat: 'dev' },
  { e: '⌨️', k: 'keyboard shortcuts', cat: 'dev' },
  { e: '🔌', k: 'plug api integration', cat: 'dev' },
  { e: '🔋', k: 'battery power', cat: 'dev' },
  { e: '📡', k: 'satellite signal webhook', cat: 'dev' },
  { e: '☁️', k: 'cloud hosting server', cat: 'dev' },
  { e: '🌐', k: 'globe web internet network', cat: 'dev' },
  { e: '🔗', k: 'link url reference', cat: 'dev' },
  { e: '🤖', k: 'robot bot automation ai', cat: 'dev' },
  { e: '🧠', k: 'brain knowledge memory', cat: 'dev' },

  // Faces & Emotions
  { e: '😀', k: 'grinning smile happy', cat: 'faces' },
  { e: '😄', k: 'smile laugh happy', cat: 'faces' },
  { e: '😁', k: 'beaming grin', cat: 'faces' },
  { e: '😅', k: 'sweat smile relief', cat: 'faces' },
  { e: '😂', k: 'joy laugh tears funny', cat: 'faces' },
  { e: '🙂', k: 'slightly smiling', cat: 'faces' },
  { e: '😉', k: 'wink', cat: 'faces' },
  { e: '😊', k: 'blush warm smile', cat: 'faces' },
  { e: '😍', k: 'heart eyes love', cat: 'faces' },
  { e: '🤩', k: 'star struck excited', cat: 'faces' },
  { e: '🥳', k: 'partying celebrate birthday', cat: 'faces' },
  { e: '😎', k: 'sunglasses cool', cat: 'faces' },
  { e: '🤔', k: 'thinking hmm ponder', cat: 'faces' },
  { e: '🧐', k: 'monocle inspect curious', cat: 'faces' },
  { e: '🤨', k: 'raised eyebrow skeptical', cat: 'faces' },
  { e: '😐', k: 'neutral', cat: 'faces' },
  { e: '😮', k: 'open mouth surprised', cat: 'faces' },
  { e: '😲', k: 'astonished', cat: 'faces' },
  { e: '😳', k: 'flushed', cat: 'faces' },
  { e: '🥺', k: 'pleading puppy', cat: 'faces' },
  { e: '😢', k: 'cry sad tear', cat: 'faces' },
  { e: '😭', k: 'sob crying', cat: 'faces' },
  { e: '😤', k: 'triumph huff', cat: 'faces' },
  { e: '🤯', k: 'exploding head mind blown', cat: 'faces' },

  // People & Gestures
  { e: '👍', k: 'thumbs up ok agree yes approve', cat: 'gestures' },
  { e: '👎', k: 'thumbs down no disagree', cat: 'gestures' },
  { e: '👏', k: 'clap applause bravo', cat: 'gestures' },
  { e: '🙌', k: 'raising hands hooray', cat: 'gestures' },
  { e: '🙏', k: 'pray please thank you thanks', cat: 'gestures' },
  { e: '🤝', k: 'handshake deal agree', cat: 'gestures' },
  { e: '👌', k: 'ok hand perfect', cat: 'gestures' },
  { e: '✌️', k: 'peace victory', cat: 'gestures' },
  { e: '🤞', k: 'crossed fingers luck', cat: 'gestures' },
  { e: '👋', k: 'wave hello hi bye', cat: 'gestures' },
  { e: '💪', k: 'muscle strong flex', cat: 'gestures' },
  { e: '👀', k: 'eyes look review watching', cat: 'gestures' },
  { e: '🙋', k: 'raising hand question', cat: 'gestures' },
  { e: '👥', k: 'busts team group people users', cat: 'gestures' },
  { e: '👤', k: 'user person profile', cat: 'gestures' },
  { e: '❤️', k: 'red heart love like', cat: 'gestures' },
  { e: '🧡', k: 'orange heart', cat: 'gestures' },
  { e: '💛', k: 'yellow heart', cat: 'gestures' },
  { e: '💚', k: 'green heart', cat: 'gestures' },
  { e: '💙', k: 'blue heart', cat: 'gestures' },
  { e: '💜', k: 'purple heart', cat: 'gestures' },
  { e: '💯', k: '100 hundred perfect', cat: 'gestures' },

  // World & Places
  { e: '🏠', k: 'house home', cat: 'places' },
  { e: '🏢', k: 'office building company', cat: 'places' },
  { e: '🏛️', k: 'classical building architecture', cat: 'places' },
  { e: '🏫', k: 'school learn academy', cat: 'places' },
  { e: '🏥', k: 'hospital health', cat: 'places' },
  { e: '🏪', k: 'store shop', cat: 'places' },
  { e: '🧭', k: 'compass navigation guide roadmap', cat: 'places' },
  { e: '🗺️', k: 'world map travel', cat: 'places' },
  { e: '✈️', k: 'airplane travel flight', cat: 'places' },
  { e: '🚗', k: 'car drive transport', cat: 'places' },
  { e: '🚆', k: 'train transit', cat: 'places' },
  { e: '⛰️', k: 'mountain peak summit', cat: 'places' },
  { e: '🌊', k: 'ocean wave water', cat: 'places' },
  { e: '☀️', k: 'sun sunny bright', cat: 'places' },
  { e: '🌙', k: 'crescent moon night dark', cat: 'places' },
  { e: '🌈', k: 'rainbow color', cat: 'places' },
  { e: '🌱', k: 'seedling grow start', cat: 'places' },
  { e: '🌿', k: 'herb leaf', cat: 'places' },
  { e: '🍀', k: 'four leaf clover luck', cat: 'places' },
  { e: '🌲', k: 'evergreen tree forest', cat: 'places' },
  { e: '🌸', k: 'cherry blossom flower', cat: 'places' },
  { e: '🌍', k: 'earth globe europe africa', cat: 'places' },

  // Creative & Fun
  { e: '🎨', k: 'palette art design ui ux', cat: 'fun' },
  { e: '🖼️', k: 'framed picture image gallery', cat: 'fun' },
  { e: '🎬', k: 'clapper board video movie', cat: 'fun' },
  { e: '🎵', k: 'musical note music audio', cat: 'fun' },
  { e: '🎧', k: 'headphones podcast listen', cat: 'fun' },
  { e: '📷', k: 'camera photo snapshot', cat: 'fun' },
  { e: '🎮', k: 'video game play', cat: 'fun' },
  { e: '🧩', k: 'puzzle piece plugin extension', cat: 'fun' },
  { e: '🎲', k: 'game die random', cat: 'fun' },
  { e: '☕', k: 'coffee tea break cafe', cat: 'fun' },
  { e: '🍵', k: 'teacup green tea', cat: 'fun' },
  { e: '🍕', k: 'pizza food lunch', cat: 'fun' },
  { e: '🍰', k: 'cake dessert', cat: 'fun' },
  { e: '🎉', k: 'party popper celebrate congrats', cat: 'fun' },
  { e: '🎊', k: 'confetti ball', cat: 'fun' },
  { e: '🎁', k: 'wrapped gift present', cat: 'fun' },
  { e: '🎈', k: 'balloon', cat: 'fun' },
  { e: '🪄', k: 'magic wand', cat: 'fun' },
];

export function EmojiGrid({
  onSelect,
  onRemove,
  removeLabel = 'Remove icon',
}: {
  onSelect: (emoji: string) => void;
  onRemove?: () => void;
  removeLabel?: string;
}) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<'all' | EmojiEntry['cat']>('all');

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return EMOJI_LIST.filter((item) => {
      if (q) return item.k.includes(q) || item.e === q;
      return category === 'all' || item.cat === category;
    });
  }, [query, category]);

  return (
    <Stack gap={6} w={280}>
      <TextInput
        size="xs"
        placeholder="Search emojis…"
        leftSection={<IconSearch size={13} />}
        value={query}
        onChange={(e) => setQuery(e.currentTarget.value)}
        aria-label="Search emojis"
      />
      {!query.trim() && (
        <div className="emoji-cats" role="tablist" aria-label="Emoji categories">
          {EMOJI_CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              role="tab"
              aria-selected={category === c.id}
              className={`emoji-cat-btn${category === c.id ? ' is-active' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setCategory(c.id)}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}
      <div className="emoji-picker-scroll">
        {items.length > 0 ? (
          <SimpleGrid cols={8} spacing={2} verticalSpacing={2}>
            {items.map((item) => (
              <UnstyledButton
                key={item.e}
                className="emoji"
                title={item.k.split(' ').slice(0, 3).join(' ')}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelect(item.e)}
              >
                {item.e}
              </UnstyledButton>
            ))}
          </SimpleGrid>
        ) : (
          <Text size="xs" c="dimmed" ta="center" py="sm">
            No emojis match
          </Text>
        )}
      </div>
      {onRemove && (
        <Button size="compact-xs" variant="subtle" color="gray" fullWidth onClick={onRemove}>
          {removeLabel}
        </Button>
      )}
    </Stack>
  );
}

/** Button that opens a compact searchable emoji picker popover without stealing editor focus. */
export function EmojiButton({ onPick, label = 'Add emoji' }: { onPick: (emoji: string) => void; label?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover opened={open} onChange={setOpen} position="top-start" shadow="md" withinPortal>
      <Popover.Target>
        <Tooltip label={label}>
          <ActionIcon
            variant="subtle"
            color="gray"
            size="sm"
            aria-label={label}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setOpen((v) => !v)}
          >
            <IconMoodSmile size={16} />
          </ActionIcon>
        </Tooltip>
      </Popover.Target>
      <Popover.Dropdown p="xs" onClick={(e) => e.stopPropagation()}>
        <EmojiGrid
          onSelect={(emoji) => {
            onPick(emoji);
            setOpen(false);
          }}
        />
      </Popover.Dropdown>
    </Popover>
  );
}

/** Typing : in comment/discussion editors suggests matching emojis right at the cursor. */
export function EmojiSuggestionMenu({ editor }: { editor: BlockNoteEditor<any, any, any> }) {
  return (
    <SuggestionMenuController
      triggerCharacter=":"
      portalElement={typeof document !== 'undefined' ? document.body : undefined}
      floatingUIOptions={{ elementProps: { style: { zIndex: 420 } } }}
      getItems={async (query) => {
        const q = query.trim().toLowerCase();
        if (!q) return [];
        return EMOJI_LIST.filter((item) => item.k.includes(q))
          .slice(0, 8)
          .map((item) => ({
            title: `${item.e} ${item.k.split(' ')[0]}`,
            subtext: item.k.split(' ').slice(0, 4).join(', '),
            onItemClick: () => editor.insertInlineContent(`${item.e} `),
          }));
      }}
    />
  );
}
