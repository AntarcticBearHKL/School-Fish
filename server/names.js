'use strict';

// Random, human-readable entity names: one English noun + six digits.
// Examples: otter482913, falcon017426, harbor830552.
// Names are stored on the entity (workspace, requirement, goal, chain) and
// used directly as flat branch leaves: tmf/<name>. Names are unique per
// project across all entity kinds, so a branch name maps back to one entity.

const crypto = require('node:crypto');

const NOUNS = Object.freeze([
  // Animals
  'aardvark', 'albatross', 'alligator', 'alpaca', 'anaconda', 'ant', 'anteater', 'antelope',
  'armadillo', 'axolotl', 'baboon', 'badger', 'barracuda', 'bat', 'bear', 'beaver', 'bee',
  'beetle', 'bison', 'boar', 'bobcat', 'buffalo', 'butterfly', 'camel', 'capybara', 'caribou',
  'cat', 'caterpillar', 'chameleon', 'cheetah', 'chicken', 'chimpanzee', 'chipmunk', 'cobra',
  'condor', 'cougar', 'cow', 'coyote', 'crab', 'crane', 'crocodile', 'crow', 'cuckoo', 'deer',
  'dingo', 'dog', 'dolphin', 'donkey', 'dove', 'dragonfly', 'duck', 'eagle', 'earthworm',
  'echidna', 'eel', 'elephant', 'elk', 'emu', 'falcon', 'ferret', 'finch', 'firefly',
  'flamingo', 'fox', 'frog', 'gazelle', 'gecko', 'gibbon', 'giraffe', 'gnat', 'goat',
  'goldfish', 'goose', 'gorilla', 'grasshopper', 'grouse', 'gull', 'hamster', 'hare', 'hawk',
  'hedgehog', 'heron', 'hippo', 'hornet', 'horse', 'hummingbird', 'hyena', 'ibis', 'iguana',
  'impala', 'jackal', 'jaguar', 'jay', 'jellyfish', 'kangaroo', 'katydid', 'kingfisher', 'kiwi',
  'koala', 'komodo', 'kookaburra', 'ladybug', 'lemur', 'leopard', 'lion', 'lizard', 'llama',
  'lobster', 'locust', 'lynx', 'macaw', 'magpie', 'mallard', 'manatee', 'mandrill', 'mantis',
  'marmot', 'meerkat', 'mink', 'mole', 'mongoose', 'monkey', 'moose', 'mosquito', 'moth',
  'mouse', 'mule', 'narwhal', 'newt', 'nightingale', 'ocelot', 'octopus', 'okapi', 'opossum',
  'orangutan', 'orca', 'oriole', 'ostrich', 'otter', 'owl', 'ox', 'oyster', 'panda', 'panther',
  'parrot', 'peacock', 'pelican', 'penguin', 'pheasant', 'pigeon', 'platypus', 'pony',
  'porcupine', 'porpoise', 'possum', 'prawn', 'puffin', 'puma', 'quail', 'rabbit', 'raccoon',
  'ram', 'rat', 'raven', 'reindeer', 'rhino', 'robin', 'rooster', 'salamander', 'salmon',
  'sandpiper', 'sardine', 'scorpion', 'seahorse', 'seal', 'shark', 'sheep', 'shrew', 'shrimp',
  'skunk', 'sloth', 'snail', 'snake', 'sparrow', 'spider', 'squid', 'squirrel', 'starfish',
  'stork', 'swallow', 'swan', 'tapir', 'tarantula', 'termite', 'tiger', 'toad', 'tortoise',
  'toucan', 'trout', 'tuna', 'turkey', 'turtle', 'urchin', 'viper', 'vulture', 'walrus',
  'warbler', 'wasp', 'weasel', 'whale', 'wolf', 'wolverine', 'wombat', 'woodpecker', 'worm',
  'wren', 'yak', 'zebra',
  // Nature and landscape
  'acorn', 'algae', 'amber', 'anemone', 'arch', 'ash', 'aurora', 'badlands', 'banyan', 'bark',
  'basin', 'bay', 'beach', 'boulder', 'branch', 'breeze', 'brook', 'bud', 'bush', 'cactus',
  'canyon', 'cape', 'cave', 'cedar', 'cliff', 'cloud', 'clover', 'coast', 'comet', 'coral',
  'cove', 'crater', 'creek', 'crest', 'crystal', 'current', 'cyclone', 'dawn', 'delta',
  'desert', 'dew', 'driftwood', 'dune', 'dusk', 'earth', 'eclipse', 'estuary', 'fern', 'field',
  'fjord', 'flame', 'flood', 'flower', 'fog', 'forest', 'fossil', 'frost', 'galaxy', 'garden',
  'geyser', 'glacier', 'glade', 'glen', 'grass', 'grove', 'gully', 'gust', 'harbor', 'haze',
  'heath', 'hedge', 'hill', 'horizon', 'iceberg', 'island', 'islet', 'ivy', 'jungle', 'lagoon',
  'lake', 'lava', 'leaf', 'lichen', 'lily', 'mangrove', 'meadow', 'mesa', 'meteor', 'mist',
  'moon', 'moss', 'mountain', 'nectar', 'nebula', 'ocean', 'oasis', 'orchid', 'peninsula',
  'pebble', 'petal', 'pine', 'plain', 'planet', 'plateau', 'pond', 'prairie', 'precipice',
  'rain', 'rainbow', 'ravine', 'reef', 'ridge', 'river', 'rock', 'root', 'rose', 'sand',
  'savanna', 'sea', 'seed', 'shadow', 'shoal', 'shore', 'sky', 'snow', 'soil', 'spring',
  'spruce', 'star', 'steam', 'stone', 'storm', 'stream', 'summit', 'sun', 'sunrise', 'sunset',
  'swamp', 'thicket', 'thunder', 'tide', 'timber', 'tornado', 'trail', 'tree', 'tundra',
  'twilight', 'valley', 'vapor', 'vine', 'volcano', 'waterfall', 'wave', 'wetland', 'willow',
  'wind', 'woodland',
  // Everyday objects and tools
  'anchor', 'anvil', 'apron', 'arrow', 'atlas', 'awl', 'badge', 'bag', 'balloon', 'banjo',
  'basket', 'battery', 'beacon', 'bead', 'beaker', 'bell', 'bellows', 'bench', 'bicycle',
  'blanket', 'boat', 'book', 'bookmark', 'bottle', 'bowl', 'box', 'bracelet', 'bucket',
  'buckle', 'button', 'cabin', 'cabinet', 'cable', 'cage', 'camera', 'candle', 'cane', 'canoe',
  'canvas', 'cap', 'carpet', 'cart', 'case', 'cask', 'castle', 'chair', 'chalk', 'chest',
  'chisel', 'clock', 'coat', 'coin', 'compass', 'couch', 'cradle', 'crate', 'crown', 'cup',
  'curtain', 'cushion', 'dagger', 'desk', 'dial', 'diary', 'dice', 'dish', 'door', 'drawer',
  'drum', 'easel', 'envelope', 'fan', 'feather', 'fence', 'fiddle', 'flag', 'flask', 'flute',
  'fork', 'fountain', 'frame', 'funnel', 'gate', 'gavel', 'gear', 'glass', 'globe', 'glove',
  'gong', 'hammer', 'hammock', 'harp', 'hat', 'helmet', 'hinge', 'hook', 'horn', 'hourglass',
  'ink', 'jar', 'jigsaw', 'journal', 'kettle', 'key', 'kite', 'knife', 'ladder', 'ladle',
  'lamp', 'lantern', 'latch', 'lens', 'lever', 'lock', 'loom', 'magnet', 'mallet', 'map',
  'mask', 'medal', 'mirror', 'mitt', 'monocle', 'mug', 'nail', 'napkin', 'needle', 'net',
  'notebook', 'oar', 'oven', 'paddle', 'padlock', 'pail', 'pan', 'paper', 'parachute', 'pen',
  'pencil', 'pendant', 'piano', 'pillow', 'pin', 'pipe', 'pitcher', 'plate', 'platter',
  'pocket', 'pot', 'pouch', 'puppet', 'purse', 'puzzle', 'quilt', 'racket', 'radio', 'raft',
  'rag', 'rake', 'ribbon', 'ring', 'rope', 'ruler', 'saddle', 'sail', 'saw', 'scarf',
  'scissors', 'screen', 'scroll', 'shawl', 'shelf', 'shield', 'shoe', 'shovel', 'sieve',
  'sign', 'silk', 'sled', 'slipper', 'soap', 'sock', 'sofa', 'spoon', 'spool', 'staff',
  'stamp', 'stand', 'staple', 'statue', 'stool', 'stove', 'string', 'suitcase', 'sword',
  'table', 'tambourine', 'teapot', 'tent', 'thimble', 'thread', 'throne', 'ticket', 'tile',
  'tin', 'tongs', 'torch', 'tower', 'toy', 'tray', 'treasure', 'tricycle', 'trough',
  'trumpet', 'tub', 'tunic', 'twine', 'umbrella', 'urn', 'vase', 'veil', 'vest', 'violin',
  'wagon', 'wallet', 'wand', 'watch', 'wheel', 'whistle', 'wig', 'window', 'wire', 'wrench',
  'yarn', 'zipper',
  // Food and plants
  'almond', 'apple', 'apricot', 'artichoke', 'asparagus', 'avocado', 'bacon', 'bagel',
  'banana', 'barley', 'basil', 'bean', 'beef', 'beet', 'berry', 'biscuit', 'blueberry',
  'bread', 'brie', 'broccoli', 'broth', 'bun', 'butter', 'cabbage', 'cake', 'candy',
  'cantaloupe', 'carrot', 'cashew', 'cauliflower', 'celery', 'cereal', 'cheese', 'cherry',
  'chestnut', 'chickpea', 'chili', 'chocolate', 'chowder', 'cider', 'cinnamon', 'clam',
  'coconut', 'coffee', 'cookie', 'corn', 'cracker', 'cranberry', 'cream', 'crepe', 'croissant',
  'cucumber', 'currant', 'curry', 'custard', 'date', 'dumpling', 'eggplant', 'fig', 'fillet',
  'flour', 'fondue', 'garlic', 'ginger', 'grape', 'gravy', 'hazelnut', 'honey', 'hummus',
  'jam', 'jelly', 'kale', 'ketchup', 'leek', 'lemon', 'lentil', 'lettuce', 'lime', 'loaf',
  'macaroni', 'mango', 'maple', 'marmalade', 'melon', 'mint', 'muffin', 'mushroom', 'mustard',
  'noodle', 'nutmeg', 'oat', 'olive', 'onion', 'orange', 'pancake', 'papaya', 'parsley',
  'pasta', 'peach', 'peanut', 'pear', 'pea', 'pecan', 'pepper', 'pesto', 'pickle', 'pie',
  'pineapple', 'pistachio', 'pizza', 'plum', 'pomegranate', 'potato', 'pretzel', 'prune',
  'pudding', 'pumpkin', 'quiche', 'quinoa', 'radish', 'raisin', 'raspberry', 'rice',
  'risotto', 'roast', 'roll', 'rosemary', 'rye', 'salad', 'salsa', 'sandwich', 'sauce',
  'sausage', 'scallion', 'scone', 'sesame', 'sherbet', 'sorbet', 'soup', 'soybean', 'spaghetti',
  'spinach', 'squash', 'stew', 'strawberry', 'strudel', 'sugar', 'sundae', 'sushi', 'syrup',
  'taco', 'taffy', 'tapioca', 'tea', 'thyme', 'toast', 'tofu', 'tomato', 'tortilla', 'treacle',
  'truffle', 'turnip', 'vanilla', 'vinegar', 'waffle', 'walnut', 'watermelon', 'wheat',
  'yogurt',
  // Places and buildings
  'abbey', 'academy', 'airport', 'alley', 'amphitheater', 'apartment', 'aquarium', 'arcade',
  'arena', 'armory', 'bakery', 'balcony', 'bazaar', 'belfry', 'bookshop', 'bridge', 'bungalow',
  'cafe', 'camp', 'canal', 'cathedral', 'chamber', 'chapel', 'church', 'cinema', 'circus',
  'citadel', 'clinic', 'cloister', 'cottage', 'courtyard', 'dam', 'dock', 'dormitory',
  'embassy', 'factory', 'farm', 'fortress', 'gallery', 'garage', 'gazebo', 'greenhouse',
  'gymnasium', 'hamlet', 'hangar', 'hostel', 'hotel', 'hut', 'igloo', 'inn', 'kiosk',
  'kitchen', 'laboratory', 'lighthouse', 'lodge', 'manor', 'market', 'mill', 'monastery',
  'museum', 'observatory', 'orchard', 'palace', 'pantry', 'parlor', 'pavilion', 'pier',
  'plaza', 'porch', 'prison', 'pyramid', 'quarry', 'ranch', 'resort', 'ruin', 'school',
  'shrine', 'stable', 'stadium', 'studio', 'tavern', 'temple', 'theater', 'town', 'tunnel',
  'villa', 'vineyard', 'warehouse', 'workshop', 'zoo',
  // People, roles and crafts
  'acrobat', 'actor', 'admiral', 'architect', 'archivist', 'archer', 'artisan', 'astronomer',
  'athlete', 'author', 'baker', 'banker', 'barber', 'bard', 'barista', 'bartender', 'botanist',
  'brewer', 'builder', 'butcher', 'captain', 'carpenter', 'cartographer', 'cashier', 'chef',
  'chemist', 'chronicler', 'cobbler', 'composer', 'conductor', 'cook', 'courier', 'curator',
  'cyclist', 'dancer', 'dentist', 'designer', 'detective', 'diver', 'doctor', 'driver',
  'druggist', 'editor', 'engineer', 'explorer', 'farmer', 'fisher', 'florist', 'gardener',
  'geologist', 'guide', 'harpist', 'historian', 'hunter', 'inventor', 'jeweler', 'journalist',
  'judge', 'juggler', 'knight', 'librarian', 'linguist', 'magician', 'mason', 'merchant',
  'miner', 'musician', 'navigator', 'novelist', 'nurse', 'painter', 'pharmacist',
  'philosopher', 'photographer', 'pilot', 'plumber', 'poet', 'potter', 'priest', 'printer',
  'professor', 'rancher', 'ranger', 'sculptor', 'sailor', 'scholar', 'scientist', 'scribe',
  'seamstress', 'shepherd', 'smith', 'soldier', 'surgeon', 'surveyor', 'tailor', 'teacher',
  'tinker', 'trader', 'trainer', 'traveler', 'tutor', 'weaver', 'writer',
  // Abstract and general nouns
  'adventure', 'advice', 'agreement', 'air', 'ambition', 'answer', 'applause', 'arc', 'area',
  'argument', 'art', 'assembly', 'attempt', 'attention', 'audience', 'balance', 'ballad',
  'battle', 'beauty', 'beginning', 'belief', 'benefit', 'blessing', 'border', 'bounty',
  'breath', 'bundle', 'burden', 'calm', 'chance', 'change', 'chapter', 'charm', 'choice',
  'circle', 'clarity', 'clash', 'clue', 'comfort', 'command', 'concept', 'concern', 'concert',
  'condition', 'conflict', 'consent', 'courage', 'course', 'craft', 'crisis', 'crowd',
  'culture', 'custom', 'cycle', 'dance', 'danger', 'debate', 'decision', 'defeat', 'defense',
  'delight', 'demand', 'design', 'desire', 'destiny', 'detail', 'device', 'dialogue',
  'difference', 'dilemma', 'direction', 'discovery', 'distance', 'division', 'doubt', 'dream',
  'duty', 'echo', 'effort', 'element', 'emotion', 'empire', 'energy', 'engine', 'enigma',
  'episode', 'era', 'error', 'escape', 'event', 'evidence', 'example', 'exchange', 'excuse',
  'exercise', 'exit', 'experience', 'experiment', 'expert', 'failure', 'faith', 'fame',
  'fashion', 'favor', 'fear', 'feature', 'feeling', 'festival', 'fiction', 'figure', 'finale',
  'flash', 'flight', 'focus', 'force', 'fortune', 'freedom', 'friendship', 'frontier',
  'future', 'gamble', 'gesture', 'gift', 'glimpse', 'grace', 'grade', 'gratitude', 'grip',
  'habit', 'harmony', 'harvest', 'hazard', 'heritage', 'hero', 'hint', 'history', 'hobby',
  'honor', 'hope', 'humor', 'idea', 'identity', 'image', 'impact', 'impulse', 'incident',
  'insight', 'instance', 'instinct', 'interest', 'invention', 'issue', 'journey', 'joy',
  'judgment', 'justice', 'kindness', 'kingdom', 'knowledge', 'labor', 'language', 'laughter',
  'law', 'legend', 'lesson', 'letter', 'level', 'liberty', 'license', 'life', 'light',
  'limit', 'link', 'list', 'logic', 'luck', 'magic', 'manner', 'mark', 'marvel', 'master',
  'matter', 'meaning', 'measure', 'melody', 'memory', 'message', 'method', 'might', 'miracle',
  'mission', 'mistake', 'moment', 'mood', 'motion', 'motive', 'mystery', 'myth', 'nature',
  'need', 'nerve', 'notice', 'notion', 'oath', 'object', 'offer', 'opinion', 'option', 'order',
  'origin', 'outcome', 'outline', 'pace', 'pain', 'parade', 'pardon', 'part', 'passion',
  'path', 'patience', 'pattern', 'pause', 'peace', 'peak', 'penalty', 'people', 'perch',
  'period', 'permit', 'phrase', 'picture', 'plan', 'pleasure', 'pledge', 'plot', 'poem',
  'point', 'policy', 'portion', 'pose', 'position', 'possibility', 'power', 'practice',
  'praise', 'prayer', 'present', 'pride', 'principle', 'print', 'prize', 'problem', 'process',
  'produce', 'profit', 'program', 'progress', 'promise', 'proof', 'proposal', 'prospect',
  'protection', 'protest', 'proverb', 'purpose', 'quality', 'question', 'quest', 'quiet',
  'race', 'rage', 'range', 'rank', 'ransom', 'rate', 'reason', 'rebel', 'receipt', 'record',
  'refuge', 'regret', 'relation', 'release', 'relief', 'remark', 'remedy', 'reply', 'report',
  'request', 'reserve', 'respect', 'rest', 'result', 'return', 'revenge', 'review', 'reward',
  'rhythm', 'right', 'risk', 'ritual', 'rival', 'role', 'romance', 'route', 'routine', 'rule',
  'rumor', 'sacrifice', 'safety', 'saga', 'sample', 'sanction', 'scene', 'schedule', 'scheme',
  'scope', 'search', 'season', 'secret', 'section', 'security', 'selection', 'sense',
  'sentence', 'sequence', 'series', 'service', 'session', 'setting', 'shape', 'share',
  'shelter', 'shift', 'shock', 'signal', 'silence', 'skill', 'slumber', 'society', 'solution',
  'song', 'sorrow', 'sound', 'source', 'space', 'spark', 'speech', 'speed', 'spirit', 'stage',
  'standard', 'state', 'statement', 'status', 'stay', 'step', 'story', 'strategy', 'strength',
  'stress', 'strike', 'structure', 'struggle', 'style', 'subject', 'success', 'suggestion',
  'summary', 'supply', 'support', 'surprise', 'symbol', 'system', 'tactic', 'tale', 'talent',
  'task', 'taste', 'team', 'temper', 'term', 'test', 'theme', 'theory', 'thought', 'threat',
  'thrill', 'time', 'title', 'tone', 'tool', 'topic', 'tradition', 'tragedy', 'train', 'trait',
  'treaty', 'trend', 'trial', 'tribute', 'trick', 'trip', 'triumph', 'trust', 'truth', 'turn',
  'type', 'union', 'unit', 'value', 'venture', 'version', 'victory', 'view', 'vision',
  'visit', 'voice', 'vow', 'voyage', 'wage', 'warning', 'way', 'wealth', 'weather', 'welcome',
  'whisper', 'will', 'wing', 'wish', 'wit', 'wonder', 'word', 'work', 'world', 'worry',
  'worth', 'wound', 'wrath', 'yield', 'youth', 'zeal', 'zone',
]);

const TAKEN_ATTEMPTS = 2000;

function randomSixDigits() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function generateName() {
  return `${NOUNS[crypto.randomInt(NOUNS.length)]}${randomSixDigits()}`;
}

function uniqueName(isTaken) {
  for (let attempt = 0; attempt < TAKEN_ATTEMPTS; attempt += 1) {
    const name = generateName();
    if (typeof isTaken !== 'function' || !isTaken(name)) return name;
  }
  throw new Error('could not allocate a unique entity name');
}

function uniqueProjectName(projectId) {
  const { getDb } = require('./db/connection');
  const db = getDb();
  const pid = String(projectId || '');
  const convStmt = db.prepare('SELECT 1 AS x FROM conversations WHERE project_id = ? AND name = ? LIMIT 1');
  const rawStmt = db.prepare('SELECT 1 AS x FROM raw_requirements WHERE project_id = ? AND name = ? LIMIT 1');
  const goalStmt = db.prepare('SELECT 1 AS x FROM goals WHERE project_id = ? AND name = ? LIMIT 1');
  const chainStmt = db.prepare(`SELECT 1 AS x FROM blocks b JOIN conversations c ON c.id = b.conversation_id
    WHERE c.project_id = ? AND b.kind = 'agent' AND json_extract(b.input_meta, '$.chainName') = ? LIMIT 1`);
  return uniqueName(name => !!(
    convStmt.get(pid, name)
    || rawStmt.get(pid, name)
    || goalStmt.get(pid, name)
    || chainStmt.get(pid, name)
  ));
}

function projectNameTaken(projectId, name) {
  const value = String(name || '').trim();
  if (!value) return false;
  const { getDb } = require('./db/connection');
  const db = getDb();
  const pid = String(projectId || '');
  if (db.prepare('SELECT 1 AS x FROM conversations WHERE project_id = ? AND name = ? LIMIT 1').get(pid, value)) return true;
  if (db.prepare('SELECT 1 AS x FROM raw_requirements WHERE project_id = ? AND name = ? LIMIT 1').get(pid, value)) return true;
  if (db.prepare('SELECT 1 AS x FROM goals WHERE project_id = ? AND name = ? LIMIT 1').get(pid, value)) return true;
  return !!db.prepare(`SELECT 1 AS x FROM blocks b JOIN conversations c ON c.id = b.conversation_id
    WHERE c.project_id = ? AND b.kind = 'agent' AND json_extract(b.input_meta, '$.chainName') = ? LIMIT 1`).get(pid, value);
}

function uniqueWorkspaceName(projectId) { return uniqueProjectName(projectId); }
function uniqueRequirementName(projectId) { return uniqueProjectName(projectId); }
function uniqueGoalName(projectId) { return uniqueProjectName(projectId); }
function uniqueChainName(projectId) { return uniqueProjectName(projectId); }

module.exports = {
  NOUNS,
  generateName,
  uniqueName,
  uniqueProjectName,
  projectNameTaken,
  uniqueWorkspaceName,
  uniqueRequirementName,
  uniqueGoalName,
  uniqueChainName,
};
