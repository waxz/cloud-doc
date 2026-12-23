import { ActionIcon, Menu, Text, Tooltip, useMantineColorScheme } from '@mantine/core';
import { IconCheck, IconPalette } from '@tabler/icons-react';
import { useState } from 'react';
import { THEMES, applyTheme, storedTheme, type ThemeId } from './themes';

export function ThemeMenu({ size }: { size: 'md' | 'lg' }) {
  const { setColorScheme } = useMantineColorScheme();
  const [current, setCurrent] = useState<ThemeId>(storedTheme);
  const choose = (id: ThemeId) => {
    setColorScheme(applyTheme(id));
    setCurrent(id);
  };
  return (
    // Read the choice again on opening: another header may have changed it.
    <Menu position="bottom-end" withinPortal width={230} onOpen={() => setCurrent(storedTheme())}>
      <Menu.Target>
        <Tooltip label="Theme">
          <ActionIcon variant="default" size={size} aria-label="Theme">
            <IconPalette size={18} />
          </ActionIcon>
        </Tooltip>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>Theme</Menu.Label>
        {THEMES.map((t) => (
          <Menu.Item
            key={t.id}
            aria-label={t.label}
            aria-current={t.id === current}
            leftSection={<span className="theme-swatch" style={{ background: t.swatch, color: t.accent }} />}
            rightSection={t.id === current ? <IconCheck size={14} /> : null}
            onClick={() => choose(t.id)}
          >
            <Text size="sm" fw={600}>{t.label}</Text>
            <Text size="xs" c="dimmed">{t.hint}</Text>
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}
