// Test script for Claude API integration
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

// Import Claude integration
const { anthropicIntegration } = require('../ai/claudeIntegration');

/**
 * Test the Claude API with a simple refactoring example
 * Run this with: node src/tests/test-claude-integration.js
 */
async function testClaudeIntegration() {
  console.log('Testing Claude API integration...');
  
  // Get API key from environment or command line
  const apiKey = process.env.ANTHROPIC_API_KEY || process.argv[2];
  if (!apiKey) {
    console.error('Error: ANTHROPIC_API_KEY not found in environment or as command line argument');
    console.log('Usage: ANTHROPIC_API_KEY=your_key node test-claude-integration.js');
    console.log('   or: node test-claude-integration.js your_key');
    process.exit(1);
  }
  
  // Mock clone sources for testing
  const mockSources = [
    {
      $: {
        file: 'example/test1.js',
        startline: 1,
        endline: 10
      },
      content: `function calculateAreaRect(width, height) {
  return width * height;
}` 
    },
    {
      $: {
        file: 'example/test2.js',
        startline: 5,
        endline: 14
      },
      content: `function calculateAreaSquare(side) {
  return side * side;
}`
    }
  ];
  
  try {
    console.log('Calling Claude API...');
    
    // Simple prompt for testing
    const testPrompt = `
You are a code refactoring assistant.

Refactor these two similar functions into a more generic solution:

Function 1:
\`\`\`javascript
function calculateAreaRect(width, height) {
  return width * height;
}
\`\`\`

Function 2:
\`\`\`javascript
function calculateAreaSquare(side) {
  return side * side;
}
\`\`\`

Return your answer as a JSON array with a single object containing these fields:
- file: example/refactored.js
- startline: 1
- endline: 10
- replacement: your refactored solution
- explanation: why you made these changes
`;
    
    // Call the API
    await anthropicIntegration(mockSources, apiKey, testPrompt);
    
    console.log('Claude integration test complete!');
  } catch (error) {
    console.error('Error testing Claude integration:', error);
  }
}

// Run the test
testClaudeIntegration();
