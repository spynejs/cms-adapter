const LINE = '──────────────────────────────────────────────────────';

const formatLogOutput = function({ title, sections }) {
  const lines = [];

  //console.log("OUTPUT HERE IS ",{title, sections})

  lines.push(LINE);
  lines.push(`${title}`);
  lines.push('');

  sections.forEach(section => {
    lines.push(`${section.label}`);
    section.entries.forEach(([key, value]) => {
      lines.push(`  → ${key}: ${value}`);
    });
    lines.push('');
  });

  lines.push('Ready.');
  lines.push(LINE);

  return lines.join('\n');
}

const startupFormatBlock = function(serverProps = {}) {

  // 1. Destructure props with defaults for cleaner access
  const {
    title = 'SpyneJS CMS Connected', // Handle the loose 'title' variable
    port = 8223,
    registryHost = 'localhost',
    registryPort = 52931,
    dataDirectory = '/src/static/data'
  } = serverProps;

  // 2. Build the Object directly (No JSON.parse needed)
  // The site's own address is printed by webpack-dev-server ("Project is
  // running at"), not here: this block is about the two helper servers, and
  // says so, because the first address a newcomer sees should not be mistaken
  // for the site.
  const getBlockData = () => {
    return {
      title,
      sections: [{
        label: 'Your site',
        entries: [
          ['Address', 'the "Loopback" line that webpack-dev-server prints above'],
          ['Panels', 'ctrl+alt+p hides and shows the CMS panel and the console']
        ]
      },
        {
          label: 'CMS server (saves edits to your data files; not your site)',
          entries: [
            ['Address', `http://localhost:${port}`],
            ['Data Directory', dataDirectory],
            ['Adapter', '@spynejs/cms-adapter']
          ]
        },
        {
          label: 'Registry (tells the CMS panel which CMS server belongs to which app)',
          entries: [
            ['Address', `http://${registryHost}:${registryPort}`],
            ['Mode', 'Local'],
            ['Status', 'Active']
          ]
        }
      ]
    };
  };

  const data = getBlockData();
  const output = formatLogOutput(data);
  console.log(output)
};


module.exports = {startupFormatBlock, formatLogOutput}
