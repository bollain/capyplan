const aliasPrefixes = [
    'Waffle', 'Disco', 'Cosmic', 'Turbo', 'Sleepy', 'Spicy',
    'Cinnamon', 'Espresso', 'Cloud',
];
const aliasAnimals = [
    'Capybara', 'Axolotl', 'Penguin', 'Otter', 'Llama', 'Raccoon',
    'Wombat', 'Possum', 'Goose', 'Octopus',
];
export const inclinedAliases = aliasPrefixes.flatMap(prefix => aliasAnimals.map(animal => `${prefix} ${animal}`));

export const inclinedAvatars = [
    '🦫', '🦦', '🦝', '🐧', '🦙', '🦊', '🐸', '🐙', '🦔', '🦥', '🐢', '🦆',
    '🦩', '🦕',
];
