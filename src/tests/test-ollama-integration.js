// Test script for Ollama integration
const { ollamaIntegration } = require('../ai/ollamaIntegration');

// Mock VS Code API for testing
const mockVscode = {
  window: {
    showErrorMessage: (msg) => console.log('ERROR:', msg),
    showWarningMessage: (msg) => console.log('WARNING:', msg),
    showInformationMessage: (msg) => console.log('INFO:', msg),
    withProgress: (options, callback) => {
      console.log('PROGRESS:', options.title);
      return callback();
    },
    createOutputChannel: (name) => ({
      clear: () => {},
      appendLine: (text) => console.log('OUTPUT:', text),
      show: () => {}
    })
  },
  workspace: {
    getConfiguration: (section) => ({
      get: (key, defaultValue) => {
        const config = {
          'ollamaEndpoint': 'http://localhost:11434',
          'ollamaModel': 'codellama'
        };
        return config[key] || defaultValue;
      }
    })
  },
  ProgressLocation: {
    Notification: 15
  }
};

// Mock the vscode module
require.cache[require.resolve('vscode')] = {
  exports: mockVscode
};

// Test data - mock clone sources
const testClones = [
  {
    $: {
      file: 'test/example1.js',
      startline: '10',
      endline: '15'
    }
  },
  {
    $: {
      file: 'test/example2.js', 
      startline: '20',
      endline: '25'
    }
  }
];

// Mock file system
const fs = require('fs').promises;
const originalReadFile = fs.readFile;

fs.readFile = async (filePath, encoding) => {
  // Return mock code content
  const mockContent = `function example() {
    console.log("Hello world");
    const x = 5;
    const y = 10;
    return x + y;
}

function anotherExample() {
    console.log("Hello world");
    const a = 5;
    const b = 10;
    return a + b;
}`;

  return mockContent;
};

// Mock getCurrentFolder
const utils = require('../ai/utils');
utils.getCurrentFolder = () => '/mock/workspace';

async function testOllamaIntegration() {
  console.log('Testing Ollama Integration...');
  
  try {
    // Test with custom RAG prompt
    const ragPrompt = `
You are an expert code refactoring assistant with knowledge of best practices.

Context: The following code snippets are near-duplicates that need refactoring.

Instructions:
1. Analyze the duplicate patterns
2. Suggest a unified approach that eliminates redundancy
3. Return JSON in the exact format specified

Format: Return strictly valid JSON array with this structure:
[
  {
    "file": "path/to/file.js",
    "startline": 10,
    "endline": 15, 
    "replacement": "refactored code here",
    "explanation": "Brief explanation of the refactoring approach"
  }
]

Code to refactor:
// File: test/example1.js, Lines: 10-15
function example() {
    console.log("Hello world");
    const x = 5;
    const y = 10;
    return x + y;
}

// File: test/example2.js, Lines: 20-25
function anotherExample() {
    console.log("Hello world");
    const a = 5;
    const b = 10;
    return a + b;
}
`;

    const result = await ollamaIntegration(testClones, ragPrompt);
    
    if (result && Array.isArray(result)) {
      console.log('✅ Ollama integration test passed!');
      console.log('Refactoring suggestions:', JSON.stringify(result, null, 2));
    } else {
      console.log('❌ Test failed: No valid result returned');
    }
    
  } catch (error) {
    if (error.message.includes('Cannot connect to Ollama')) {
      console.log('⚠️  Ollama is not running. Start it with: ollama serve');
      console.log('   Then install a model with: ollama pull codellama');
    } else {
      console.log('❌ Test failed with error:', error.message);
    }
  }
}

// Run the test
if (require.main === module) {
  testOllamaIntegration().catch(console.error);
}

module.exports = { testOllamaIntegration };
